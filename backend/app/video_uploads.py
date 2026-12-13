"""影片分段上傳。

一支影片一個工作階段：data/uploads/<編號>.json（中繼資料）和 <編號>.part（已收到的位元組）。
暫存檔的大小就是進度，所以斷線或重啟服務後都能接著傳。
完成時直接改名搬進媒體資料夾（同一顆硬碟，不佔兩份空間）。
"""

from __future__ import annotations

import errno
import json
import logging
import os
import re
import shutil
import threading
import time
import uuid
from collections import defaultdict
from collections.abc import AsyncIterator
from datetime import date
from pathlib import Path
from typing import Any

from fastapi import Request
from fastapi.concurrency import run_in_threadpool
from sqlalchemy import func, select
from sqlalchemy.orm import Session
from starlette.requests import ClientDisconnect

from .core.config import Settings
from .core.errors import DomainError
from .db.models import Photo
from .db.session import get_engine
from .gallery import album_to_dict, commit_new_photos, get_album, photo_to_dict
from .infrastructure.files import discard_files
from .infrastructure.images import request_variants
from .infrastructure.video import extract_poster, find_tools, probe

logger = logging.getLogger(__name__)

VIDEO_TYPES = {".mp4": "video/mp4", ".mov": "video/quicktime"}
CHUNK_BYTES = 8 * 1024 * 1024
MAX_CHUNK_BYTES = 16 * 1024 * 1024
MAX_ACTIVE_UPLOADS = 4
# 多久沒有新資料就不再算「進行中」（不佔同時上傳名額、不預留空間）。
ACTIVE_SECONDS = 10 * 60
STALE_SECONDS = 24 * 60 * 60
_ID = re.compile(r"^[0-9a-f]{32}$")

_state_lock = threading.Lock()
# 同一個上傳只讓最新的那個請求寫入：斷線後重傳時，舊連線可能還掛著。
_writers: dict[str, object] = {}
_complete_locks: defaultdict[str, threading.Lock] = defaultdict(threading.Lock)


def _size_text(value: int) -> str:
    if value >= 1024**3:
        return f"{value / 1024**3:.1f} GB".replace(".0 GB", " GB")
    return f"{max(0, value) // 1024**2} MB"


def client_may_upload(request: Request, settings: Settings) -> bool:
    """影片上傳只開放給 Tailscale 裝置和本機（FLOWFOLIO_VIDEO_UPLOAD_NETWORK=any 可解除）。

    Tailscale Serve 會替 tailnet 的請求加上使用者標頭、並移除外來的同名標頭；Funnel 不會加。
    服務只聽 127.0.0.1，所以本機直接連線是「沒有轉送標頭、主機名稱是本機」。
    """
    if settings.video_upload_network == "any":
        return True
    if request.headers.get("tailscale-user-login"):
        return True
    return (
        "x-forwarded-for" not in request.headers
        and request.url.hostname in {"127.0.0.1", "localhost", "::1"}
        and (request.client is not None and request.client.host in {"127.0.0.1", "::1"})
    )


def capability(request: Request, settings: Settings) -> dict[str, Any]:
    return {
        "available": find_tools(settings) is not None,
        "allowed": client_may_upload(request, settings),
        "max_bytes": settings.video_max_bytes,
    }


def require_allowed(request: Request, settings: Settings) -> None:
    if not client_may_upload(request, settings):
        raise DomainError("影片要開啟 Tailscale 才能上傳（照片不受影響）", 403, "video_network")


def _meta_path(settings: Settings, upload_id: str) -> Path:
    if not _ID.match(upload_id):
        raise DomainError("找不到這個上傳", 404, "upload_gone")
    return settings.upload_dir / f"{upload_id}.json"


def _part_path(settings: Settings, upload_id: str) -> Path:
    return _meta_path(settings, upload_id).with_suffix(".part")


def _read_meta(settings: Settings, upload_id: str) -> dict[str, Any]:
    try:
        return json.loads(_meta_path(settings, upload_id).read_text(encoding="utf-8"))
    except (FileNotFoundError, ValueError) as exc:
        raise DomainError("找不到這個上傳，請重新選檔", 404, "upload_gone") from exc


def _write_meta(settings: Settings, upload_id: str, meta: dict[str, Any]) -> None:
    path = _meta_path(settings, upload_id)
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(meta, ensure_ascii=False), encoding="utf-8")
    os.replace(temporary, path)


def _received(settings: Settings, upload_id: str) -> int:
    try:
        return _part_path(settings, upload_id).stat().st_size
    except FileNotFoundError:
        return 0


def _sessions(settings: Settings) -> list[tuple[str, int, int, float]]:
    """未完成的上傳：(編號, 宣告大小, 已收到, 最後活動時間)。"""
    rows = []
    for path in settings.upload_dir.glob("*.json"):
        try:
            meta = json.loads(path.read_text(encoding="utf-8"))
            if "result" in meta:
                continue
            file = path.with_suffix(".part")
            if "moving" in meta and not file.is_file():  # 已搬走、還沒寫進資料庫，也要算進總量
                file = settings.media_dir / meta["moving"]["storage_key"]
            stat = file.stat()
            rows.append((path.stem, int(meta["size"]), stat.st_size, stat.st_mtime))
        except (OSError, ValueError, KeyError):
            continue
    return rows


def cleanup_stale(settings: Settings) -> None:
    """清掉超過一天沒動靜的暫存檔（含已完成上傳留下的結果紀錄）。"""
    if not settings.upload_dir.is_dir():
        return
    cutoff = time.time() - STALE_SECONDS
    for path in settings.upload_dir.glob("*"):
        try:
            newest = path.stat().st_mtime
            sibling = path.with_suffix(".part")
            if sibling.is_file():
                newest = max(newest, sibling.stat().st_mtime)
            if newest < cutoff:
                path.unlink(missing_ok=True)
        except OSError:
            logger.warning("無法清除上傳暫存：%s", path.name, exc_info=True)


def _check_space(db: Session, settings: Settings, size: int, resuming: str | None = None) -> None:
    """名額、硬碟和總量夠不夠再收 size 這麼大的影片；resuming 是閒置後接著傳的上傳編號。"""
    now = time.time()
    sessions = _sessions(settings)
    already = sum(row[2] for row in sessions if row[0] == resuming)
    sessions = [row for row in sessions if row[0] != resuming]
    active = [row for row in sessions if now - row[3] < ACTIVE_SECONDS]
    if len(active) >= MAX_ACTIVE_UPLOADS:
        raise DomainError("同時上傳的影片太多，請等前面的傳完", 429, "video_busy")
    # 進行中的上傳要預留還沒寫入的部分。
    pending = sum(declared - received for _, declared, received, _ in active)
    free = (
        shutil.disk_usage(settings.upload_dir).free
        + already
        - pending
        - settings.video_min_free_bytes
    )
    stored = db.scalar(select(func.sum(Photo.size_bytes)).where(Photo.kind == "video")) or 0
    staged = sum(
        declared if now - touched < ACTIVE_SECONDS else received
        for _, declared, received, touched in sessions
    )
    room = min(free, settings.video_quota_bytes - stored - staged)
    if size > room:
        raise DomainError(
            f"硬碟空間不足，目前最多還能傳 {_size_text(room)} 的影片", 507, "video_space"
        )


def create_upload(
    db: Session, settings: Settings, album_id: str, filename: str, size: int
) -> dict[str, Any]:
    get_album(db, album_id)
    name = Path(filename).name[-200:]
    extension = Path(name).suffix.lower()
    if extension not in VIDEO_TYPES:
        raise DomainError("影片只接受 MP4 或 MOV", 422, "invalid_video_type")
    if size > settings.video_max_bytes:
        raise DomainError(
            f"超過單支上限 {_size_text(settings.video_max_bytes)}", 413, "video_too_large"
        )
    if not find_tools(settings):
        raise DomainError("伺服器找不到 ffmpeg，目前不能收影片", 503, "video_unavailable")
    settings.upload_dir.mkdir(parents=True, exist_ok=True)
    upload_id = uuid.uuid4().hex
    with _state_lock:
        cleanup_stale(settings)
        _check_space(db, settings, size)
        _part_path(settings, upload_id).touch()
        _write_meta(settings, upload_id, {"album_id": album_id, "filename": name, "size": size})
    return {"upload_id": upload_id, "chunk_size": CHUNK_BYTES, "received": 0}


def _all_received(meta: dict[str, Any]) -> bool:
    """已經收齊並開始存入（或已存入）：暫存檔可能已經搬走，不能再看它的大小。"""
    return "moving" in meta or "result" in meta


def upload_status(settings: Settings, upload_id: str) -> dict[str, Any]:
    meta = _read_meta(settings, upload_id)
    received = meta["size"] if _all_received(meta) else _received(settings, upload_id)
    return {"received": received, "size": meta["size"]}


def _write(path: Path, upload_id: str, token: object, data: bytes) -> None:
    with _state_lock:
        if _writers.get(upload_id) is not token:
            raise DomainError("這段已由新的連線接手", 409, "upload_offset")
        with path.open("ab") as stream:
            stream.write(data)


def _begin_chunk(settings: Settings, upload_id: str, offset: int, token: object) -> dict[str, Any]:
    with _state_lock:
        meta = _read_meta(settings, upload_id)
        if _all_received(meta):
            return meta
        size = _received(settings, upload_id)
        if offset != size:
            raise DomainError(f"上傳位置不符，目前收到 {size} 位元組", 409, "upload_offset")
        part = _part_path(settings, upload_id)
        if part.is_file() and time.time() - part.stat().st_mtime >= ACTIVE_SECONDS:
            # 閒置太久，原本預留的空間和名額已經讓給別人，要重新確認。
            with Session(get_engine()) as db:
                _check_space(db, settings, meta["size"], resuming=upload_id)
            part.touch()
        # 傳送期間備份等工作也會用到硬碟，每一段都重新看實際剩下多少。
        if shutil.disk_usage(settings.upload_dir).free < settings.video_min_free_bytes:
            raise DomainError("硬碟空間不足，上傳停止", 507, "video_space")
        _writers[upload_id] = token
        return meta


async def append_chunk(
    settings: Settings, upload_id: str, offset: int, body: AsyncIterator[bytes]
) -> dict[str, int]:
    """把一段原始位元組接在暫存檔後面，邊收邊寫，不整段放進記憶體。"""
    token = object()
    meta = await run_in_threadpool(_begin_chunk, settings, upload_id, offset, token)
    if _all_received(meta):
        return {"received": meta["size"]}
    part = _part_path(settings, upload_id)
    in_request = 0
    buffer = bytearray()

    async def flush() -> None:
        if buffer:
            await run_in_threadpool(_write, part, upload_id, token, bytes(buffer))
            buffer.clear()

    try:
        try:
            async for piece in body:
                in_request += len(piece)
                if in_request > MAX_CHUNK_BYTES or offset + in_request > meta["size"]:
                    raise DomainError("上傳內容超過宣告的大小", 413, "chunk_too_large")
                buffer += piece
                if len(buffer) >= 1024 * 1024:
                    await flush()
        except ClientDisconnect:
            pass  # 連線中斷時，已經收到的部分也留著，下次從這裡接。
        await flush()
    except OSError as exc:
        if exc.errno == errno.ENOSPC:
            raise DomainError("硬碟空間不足，上傳暫停", 507, "video_space") from exc
        raise
    return {"received": _received(settings, upload_id)}


def _finished(db: Session, meta: dict[str, Any]) -> dict[str, Any]:
    result = meta["result"]
    photo = db.get(Photo, result["photo_id"]) if result["photo_id"] else None
    return {
        "added": [photo_to_dict(photo)] if photo else [],
        "skipped": result["skipped"],
        "album": album_to_dict(db, get_album(db, meta["album_id"])),
    }


def _record_result(settings: Settings, upload_id: str, meta: dict[str, Any], added: bool) -> None:
    photo_id = meta.pop("moving")["photo_id"]
    meta["result"] = {"photo_id": photo_id if added else None, "skipped": 0 if added else 1}
    _write_meta(settings, upload_id, meta)


def _undo_move(settings: Settings, upload_id: str, meta: dict[str, Any]) -> None:
    """沒有寫進資料庫：把影片搬回暫存位置，重試時不必整支重傳。"""
    moving = meta["moving"]
    stored = settings.media_dir / moving["storage_key"]
    if stored.is_file():
        os.replace(stored, _part_path(settings, upload_id))
    discard_files([settings.media_dir / moving["poster_key"]])
    try:
        stored.parent.rmdir()  # 相簿已被刪除時留下的空資料夾
    except OSError:
        pass
    del meta["moving"]
    _write_meta(settings, upload_id, meta)


def _settle(db: Session, settings: Settings, upload_id: str, meta: dict[str, Any]) -> None:
    """存入途中中斷過：以資料庫為準，有紀錄就算完成，沒有就搬回暫存位置。"""
    if db.get(Photo, meta["moving"]["photo_id"]):
        _record_result(settings, upload_id, meta, True)
    else:
        _undo_move(settings, upload_id, meta)


def recover_interrupted(db: Session, settings: Settings) -> None:
    """啟動時處理「影片已搬進媒體資料夾、還沒確定有沒有寫進資料庫」就中斷的上傳。"""
    for path in settings.upload_dir.glob("*.json"):
        try:
            meta = json.loads(path.read_text(encoding="utf-8"))
            if "moving" not in meta:
                continue
            _settle(db, settings, path.stem, meta)
        except (OSError, ValueError, KeyError):
            logger.warning("無法復原中斷的影片上傳：%s", path.name, exc_info=True)


def complete_upload(db: Session, settings: Settings, upload_id: str) -> dict[str, Any]:
    """驗證、取封面、查重、寫入資料庫。重複呼叫回傳同樣的結果（回應遺失時可安全重試）。"""
    _read_meta(settings, upload_id)  # 不存在的編號不用建立鎖
    with _complete_locks[upload_id]:
        meta = _read_meta(settings, upload_id)
        if "moving" in meta:
            _settle(db, settings, upload_id, meta)
        if "result" in meta:
            return _finished(db, meta)
        part = _part_path(settings, upload_id)
        if _received(settings, upload_id) != meta["size"]:
            raise DomainError("影片還沒傳完", 409, "upload_incomplete")
        try:
            album_id = get_album(db, meta["album_id"]).id
            db.rollback()  # 檢查影片可能要排隊很久，期間不占用資料庫連線
            info = probe(settings, part)
        except DomainError as exc:
            if exc.status_code in (404, 422):
                cancel_upload(settings, upload_id)
            raise

        photo_id = str(uuid.uuid4())
        extension = Path(meta["filename"]).suffix.lower()
        storage_key = f"gallery/{album_id}/{photo_id}{extension}"
        poster_key = f"gallery/{album_id}/{photo_id}.poster.jpg"
        poster = settings.media_dir / poster_key
        # 封面先放暫存區：取封面要一段時間，期間相簿資料夾可能被清掉。
        staged_poster = settings.upload_dir / f"{upload_id}.poster.jpg"
        try:
            extract_poster(settings, part, staged_poster, info)
            # 從這裡開始不能取消；先記下要搬去哪裡，中途當機時下次啟動才搬得回來。
            with _state_lock:
                _read_meta(settings, upload_id)  # 檢查期間已被取消就不再存入
                meta["moving"] = {
                    "photo_id": photo_id,
                    "storage_key": storage_key,
                    "poster_key": poster_key,
                }
                _write_meta(settings, upload_id, meta)
                _writers.pop(upload_id, None)
            poster.parent.mkdir(parents=True, exist_ok=True)
            os.replace(staged_poster, poster)
            os.replace(part, settings.media_dir / storage_key)
            photo = Photo(
                id=photo_id,
                album_id=album_id,
                storage_key=storage_key,
                original_name=meta["filename"],
                mime_type=VIDEO_TYPES[extension],
                size_bytes=meta["size"],
                taken_date=info.taken_date or date.today(),
                kind="video",
                duration_ms=info.duration_ms,
                width=info.width,
                height=info.height,
                video_codec=info.codec,
                poster_key=poster_key,
            )
            added = commit_new_photos(db, settings, album_id, [photo])
        except Exception as exc:
            db.rollback()
            discard_files([staged_poster])
            if "moving" in meta:
                _undo_move(settings, upload_id, meta)
            cancelled = not _meta_path(settings, upload_id).is_file()
            if cancelled or getattr(exc, "code", None) == "album_not_found":
                cancel_upload(settings, upload_id)
            raise
        _record_result(settings, upload_id, meta, bool(added))
    if added:
        request_variants(settings, photo_id, poster)
    return _finished(db, meta)


def cancel_upload(settings: Settings, upload_id: str) -> None:
    meta = _meta_path(settings, upload_id)
    with _state_lock:
        try:
            state = _read_meta(settings, upload_id)
        except DomainError:
            state = {}
        if "moving" in state or "result" in state:
            raise DomainError("影片已經傳完，不能取消", 409, "upload_finishing")
        _writers.pop(upload_id, None)
        for path in (meta, meta.with_suffix(".part")):
            try:
                path.unlink(missing_ok=True)
            except OSError:
                logger.warning("無法刪除上傳暫存：%s", path.name, exc_info=True)
