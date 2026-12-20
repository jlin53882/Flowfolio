"""資料庫與圖片的一致性備份。"""

from __future__ import annotations

import hashlib
import json
import logging
import re
import shutil
import sqlite3
import tempfile
import uuid
import zipfile
from contextlib import closing
from datetime import date, datetime
from pathlib import Path
from typing import BinaryIO

from ..core.config import Settings
from ..core.errors import DomainError
from .files import media_lock
from .storage import ensure_free_space
from .uploads import IMAGE_SUFFIXES

logger = logging.getLogger(__name__)

# 檔名時間是本機時間，含微秒；只有這種檔名會被自動清理，舊格式或手動放進來的檔案不動。
BACKUP_NAME = re.compile(r"flowfolio-backup-(\d{8})-(\d{6})-(\d{6})(-incomplete)?\.zip")
CHUNK = 1024 * 1024


def sha256_file(path: Path) -> str:
    with path.open("rb") as handle:
        return hashlib.file_digest(handle, "sha256").hexdigest()


def _backups(directory: Path) -> dict[date, list[Path]]:
    """自動命名的備份，依日期分組；日期與檔案都是新的在前。"""
    days: dict[date, list[Path]] = {}
    if directory.is_dir():
        for path in sorted(directory.iterdir(), reverse=True):
            match = BACKUP_NAME.fullmatch(path.name)
            if match:
                day = datetime.strptime(match.group(1), "%Y%m%d").date()
                days.setdefault(day, []).append(path)
    return days


def backups_today(settings: Settings) -> int:
    return len(_backups(settings.backup_dir).get(date.today(), []))


def _is_complete(path: Path) -> bool:
    return not path.stem.endswith("-incomplete")


def _prune(directory: Path, keep_days: int, newest: Path | None = None) -> None:
    """今天的全留；之前每天留一份（完整的優先），最多留 keep_days 天。

    以天為單位保留，所以一天內備份再多次，也不會擠掉前幾天的備份。
    最後一份完整備份和剛做好的這一份（newest）不論日期都不刪。
    """
    days = _backups(directory)
    everything = [path for paths in days.values() for path in paths]
    keep = {newest, next(filter(_is_complete, everything), None)}
    earlier = [paths for day, paths in days.items() if day != date.today()]
    for paths in earlier[: keep_days - 1]:
        keep.add(next(filter(_is_complete, paths), paths[0]))
    for path in (path for paths in earlier for path in paths):
        if path not in keep:
            try:
                path.unlink(missing_ok=True)
            except OSError:  # 唯讀或正被開啟：下次再清，不能因此不備份
                logger.warning("過期的備份無法刪除：%s", path.name, exc_info=True)


def _media_rows(database: sqlite3.Connection) -> tuple[list[tuple[str, int]], list[dict]]:
    """要放進備份的 (檔案 key, 大小)，以及不放進備份的影片。

    照片庫影片很大，另用 scripts/windows/backup-videos.ps1 複製；清單記下有哪些，
    還原時才對得出缺什麼。影片的封面圖照樣收錄。
    """
    # 升級前要先備份，所以舊版資料庫（還沒有照片庫或影片）也要能備份。
    tables = {row[0] for row in database.execute("SELECT name FROM sqlite_master")}
    rows: list[tuple[str, int]] = []
    videos: list[dict] = []
    if "portfolio_media" in tables:
        rows += database.execute("SELECT storage_key, size_bytes FROM portfolio_media").fetchall()
    if "photos" in tables:
        columns = {row[1] for row in database.execute("PRAGMA table_info(photos)")}
        if "kind" not in columns:
            rows += database.execute("SELECT storage_key, size_bytes FROM photos").fetchall()
        else:
            query = "SELECT storage_key, size_bytes, kind, poster_key FROM photos ORDER BY id"
            for key, size, kind, poster in database.execute(query):
                if kind != "video":
                    rows.append((key, size))
                    continue
                videos.append({"path": f"media/{key}", "size": size})
                if poster:
                    rows.append((poster, 0))  # 封面很小，檢查空間時不計
    return rows, videos


def _add_file(archive: zipfile.ZipFile, source: BinaryIO, path: Path, name: str) -> dict:
    """邊讀邊寫進 ZIP，同時算 SHA-256；清單記的就是真正寫進去的內容。"""
    entry = zipfile.ZipInfo.from_file(path, name, strict_timestamps=False)
    # 照片本身已是壓縮格式，再壓一次幾乎不會變小，只會拖慢備份。
    is_image = path.suffix.lower() in IMAGE_SUFFIXES
    entry.compress_type = zipfile.ZIP_STORED if is_image else zipfile.ZIP_DEFLATED
    digest = hashlib.sha256()
    size = 0
    with archive.open(entry, "w", force_zip64=True) as target:
        while chunk := source.read(CHUNK):
            digest.update(chunk)
            size += len(chunk)
            target.write(chunk)
    return {"path": name, "sha256": digest.hexdigest(), "size": size}


def create_backup(settings: Settings, daily_limit: int | None = None) -> dict[str, object]:
    """建立備份；同時只能有一個，期間不會刪除圖片檔，所以照片和資料庫對得起來。"""
    if not settings.database_path.is_file():
        raise FileNotFoundError("資料庫尚未建立，無法備份")
    # 刪檔也用這把鎖，但很快就放開，所以稍等一下再判定是另一個備份在跑。
    with media_lock(settings, wait_seconds=5) as acquired:
        if not acquired:
            raise DomainError("已經有備份正在進行，請稍後再試", 409, "backup_running")
        # 拿到鎖之後才數，同時按下的人不會一起通過。
        if daily_limit is not None and backups_today(settings) >= daily_limit:
            raise DomainError(f"今天已經備份 {daily_limit} 次，請明天再試", 429, "backup_limit")
        return _create_backup(settings)


def _create_backup(settings: Settings) -> dict[str, object]:
    settings.backup_dir.mkdir(parents=True, exist_ok=True)
    # 上次備份中途當機留下的半成品；拿到鎖代表沒有別的備份在寫。
    for leftover in settings.backup_dir.glob(".flowfolio-backup-*.tmp"):
        leftover.unlink(missing_ok=True)
    # 先清過期的再檢查空間，否則空間不足時永遠輪不到清理。
    _prune(settings.backup_dir, settings.backup_keep_days)
    now = datetime.now().astimezone()
    name = f"flowfolio-backup-{now:%Y%m%d-%H%M%S-%f}"
    temporary = settings.backup_dir / f".{name}.{uuid.uuid4().hex}.tmp"
    missing: list[str] = []
    try:
        with tempfile.TemporaryDirectory(prefix="flowfolio-backup-") as temp_dir:
            database_copy = Path(temp_dir) / "flowfolio.db"
            database_size = settings.database_path.stat().st_size
            ensure_free_space(Path(temp_dir), database_size)
            # sqlite3 的 with 只負責 commit/rollback、不會關閉連線；
            # Windows 會因此鎖住暫存檔，所以這裡明確 close。
            with (
                closing(sqlite3.connect(settings.database_path)) as source,
                closing(sqlite3.connect(database_copy)) as destination,
            ):
                source.backup(destination)
                media, videos = _media_rows(destination)
            ensure_free_space(settings.backup_dir, database_size + sum(size for _, size in media))
            with zipfile.ZipFile(temporary, "w", zipfile.ZIP_DEFLATED) as archive:
                with database_copy.open("rb") as handle:
                    files = [_add_file(archive, handle, database_copy, "flowfolio.db")]
                for key, _ in media:
                    path = settings.media_dir / key
                    try:
                        handle = path.open("rb")
                    except FileNotFoundError:
                        missing.append(key)
                        continue
                    with handle:
                        files.append(_add_file(archive, handle, path, f"media/{key}"))
                manifest = {
                    "version": 1,
                    "created_at": now.isoformat(),
                    "database_sha256": files[0]["sha256"],
                    "file_count": len(files),
                    "files": files,
                    "missing_files": missing,
                    "excluded_videos": videos,
                }
                archive.writestr(
                    "manifest.json", json.dumps(manifest, ensure_ascii=False, indent=2)
                )
        # 缺照片的備份從檔名就看得出來，清理時也不會取代完整的那一份。
        archive_path = settings.backup_dir / f"{name}{'-incomplete' if missing else ''}.zip"
        temporary.replace(archive_path)
    finally:
        temporary.unlink(missing_ok=True)
    _prune(settings.backup_dir, settings.backup_keep_days, archive_path)
    copy_error = _copy_elsewhere(settings, archive_path)
    return {**manifest, "archive_name": archive_path.name, "copy_error": copy_error}


def _copy_elsewhere(settings: Settings, archive: Path) -> str:
    """另存一份到 FLOWFOLIO_BACKUP_COPY_DIR；失敗不影響本機備份，回傳原因。"""
    if not settings.backup_copy_dir:
        return ""
    directory = Path(settings.backup_copy_dir)
    temporary = directory / f".{archive.name}.tmp"
    try:
        directory.mkdir(parents=True, exist_ok=True)
        _prune(directory, settings.backup_keep_days)
        ensure_free_space(directory, archive.stat().st_size)
        try:
            shutil.copyfile(archive, temporary)
            if sha256_file(temporary) != sha256_file(archive):
                return "另存的備份內容和原檔不同"
            temporary.replace(directory / archive.name)
        finally:
            temporary.unlink(missing_ok=True)
        _prune(directory, settings.backup_keep_days, directory / archive.name)
    except DomainError as exc:
        return exc.message
    except OSError as exc:
        return str(exc)
    return ""
