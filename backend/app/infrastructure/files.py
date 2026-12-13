"""照片庫與作品集共用的檔案處理：查重、刪除、備份與刪除之間的互斥。"""

from __future__ import annotations

import filecmp
import logging
import os
import time
from collections.abc import Callable, Iterable, Iterator, Sequence
from contextlib import contextmanager
from pathlib import Path
from typing import Protocol

from sqlalchemy import delete, insert, select
from sqlalchemy.orm import Session

from ..core.config import Settings
from ..db.models import AppSetting
from .images import remove_variants

if os.name == "nt":
    import msvcrt
else:
    import fcntl

logger = logging.getLogger(__name__)

# 待刪檔案記在 app_settings：key 是這個前綴加 storage_key，value 是圖片 ID。
PENDING_DELETE = "pending-delete:"


class StoredFile(Protocol):
    storage_key: str
    size_bytes: int


def has_identical_file(new_file: Path, others: Iterable[Path]) -> bool:
    """others 裡是否有和 new_file 逐位元組相同的檔案；呼叫端先用大小篩選。"""
    for other in others:
        try:
            if filecmp.cmp(other, new_file, shallow=False):
                return True
        except FileNotFoundError:
            continue  # 檔案遺失，或比對時剛好被刪除：當作沒有
    return False


def split_identical[Row: StoredFile](
    media_dir: Path, rows: Sequence[Row], stored_keys: Callable[[int], Iterable[str]]
) -> tuple[list[Row], list[Row]]:
    """把 rows 分成（新的、內容重複的）；stored_keys(大小) 回傳已存在的同大小檔案。

    只讀不寫：呼叫端先分好再寫資料庫，比對大檔案時才不會占住資料庫寫入。
    """
    fresh: list[Row] = []
    repeated: list[Row] = []
    for row in rows:
        keys = [*stored_keys(row.size_bytes)]
        keys += [other.storage_key for other in fresh if other.size_bytes == row.size_bytes]
        same = has_identical_file(media_dir / row.storage_key, (media_dir / key for key in keys))
        (repeated if same else fresh).append(row)
    return fresh, repeated


def discard_files(paths: Iterable[Path]) -> None:
    """丟棄還沒寫進資料庫的檔案；刪不掉只記錄，不蓋掉原本的錯誤。"""
    for path in paths:
        try:
            path.unlink(missing_ok=True)
        except OSError:
            logger.warning("無法刪除暫存的上傳檔案：%s", path.name, exc_info=True)


@contextmanager
def media_lock(settings: Settings, wait_seconds: float = 0) -> Iterator[bool]:
    """備份與刪檔互斥（跨程序，程式中斷時由系統釋放）；回傳是否取得。"""
    settings.resolved_data_dir.mkdir(parents=True, exist_ok=True)
    deadline = time.monotonic() + wait_seconds
    with (settings.resolved_data_dir / ".media.lock").open("a+b") as handle:
        while True:
            try:
                handle.seek(0)
                if os.name == "nt":
                    msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
                else:
                    fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except OSError:
                if time.monotonic() >= deadline:
                    yield False
                    return
                time.sleep(0.1)
        try:
            yield True
        finally:
            handle.seek(0)
            if os.name == "nt":
                msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                fcntl.flock(handle, fcntl.LOCK_UN)


def mark_for_deletion(db: Session, rows: Iterable[tuple[str, str]]) -> None:
    """和刪除紀錄同一個交易登記待刪檔案；rows 為 (圖片 ID, storage_key)。"""
    for media_id, key in rows:
        db.execute(
            insert(AppSetting)
            .prefix_with("OR IGNORE")
            .values(key=f"{PENDING_DELETE}{key}", value=media_id)
        )


def adopt_old_markers(db: Session, settings: Settings) -> None:
    """把先前版本記在 pending-delete/ 的待刪檔案改登記到資料庫，之後一起清。"""
    folder = settings.resolved_data_dir / "pending-delete"
    if not folder.is_dir():
        return
    markers = []
    for marker in folder.iterdir():
        try:
            key = marker.read_text(encoding="utf-8")
        except (OSError, ValueError):
            logger.warning("待刪紀錄無法讀取：%s", marker.name)
            continue
        # 檔名是「圖片 ID.副檔名」或「圖片 ID.poster.jpg」。
        mark_for_deletion(db, [(Path(key).name.split(".")[0], key)])
        markers.append(marker)
    db.commit()
    discard_files(markers)
    try:
        folder.rmdir()
    except OSError:
        pass


def purge_marked_files(db: Session, settings: Settings) -> None:
    """刪掉登記的原檔與縮圖。檔案正被開啟（Windows 刪不掉）或備份進行中時留到下次。"""
    with media_lock(settings) as acquired:
        if not acquired:
            return
        root = settings.media_dir.resolve()
        done = []
        pending = select(AppSetting.key, AppSetting.value).where(
            AppSetting.key.startswith(PENDING_DELETE, autoescape=True)
        )
        for key, media_id in db.execute(pending).all():
            path = (root / key.removeprefix(PENDING_DELETE)).resolve()
            try:
                path.relative_to(root)
                path.unlink(missing_ok=True)
            except ValueError:
                logger.warning("待刪檔案不在媒體目錄內，略過：%s", media_id)
            except OSError:
                logger.warning("照片檔案暫時無法刪除，稍後再試：%s", media_id)
                continue
            if not remove_variants(settings, media_id):
                continue
            done.append(key)
            try:
                path.parent.rmdir()  # 相簿或作品刪除後留下的空資料夾
            except OSError:
                pass
        for start in range(0, len(done), 500):
            db.execute(delete(AppSetting).where(AppSetting.key.in_(done[start : start + 500])))
        db.commit()
