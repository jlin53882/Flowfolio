"""照片庫：相簿與照片的資料存取。

照片放在 data/media/gallery/<相簿 ID>/ 底下，縮圖沿用作品圖片的衍生檔機制
（以照片 ID 命名，和作品圖片的 ID 不會相撞）。
"""

from __future__ import annotations

import io
import logging
import threading
import uuid
from datetime import date, datetime
from pathlib import Path
from typing import Any

from fastapi import UploadFile
from fastapi.concurrency import run_in_threadpool
from PIL import ExifTags, Image
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from .core.config import Settings
from .core.errors import DomainError
from .db.models import Photo, PhotoAlbum
from .infrastructure import pending_delete
from .infrastructure.files import has_identical_file
from .infrastructure.images import remove_variants

logger = logging.getLogger(__name__)

ALLOWED_TYPES = {"image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp"}
# 有些用戶端（例如 iOS 捷徑）不會替檔案標明格式；這時改看檔案內容判斷。
UNLABELED_TYPES = {None, "", "application/octet-stream"}
FORMAT_TO_TYPE = {"JPEG": "image/jpeg", "PNG": "image/png", "WEBP": "image/webp"}
MAX_PIXELS = 8000
MAX_FILES_PER_UPLOAD = 50
COVER_COUNT = 6

# 讓「查重＋寫入紀錄」一次只做一個：斷線重試和原本那次同時進來也不會存成兩張。
_commit_lock = threading.Lock()


def photo_to_dict(photo: Photo) -> dict[str, Any]:
    base = f"/api/v1/gallery/photos/{photo.id}/file"
    data = {
        "id": photo.id,
        "album_id": photo.album_id,
        "kind": photo.kind,
        "original_name": photo.original_name,
        "mime_type": photo.mime_type,
        "size_bytes": photo.size_bytes,
        "taken_date": photo.taken_date.isoformat(),
        "url": base,
        **{f"{name}_url": f"{base}?variant={name}" for name in ("thumb", "card", "view")},
    }
    if photo.kind == "video":
        data.update(
            duration_ms=photo.duration_ms,
            width=photo.width,
            height=photo.height,
            video_codec=photo.video_codec,
            play_url=f"{base}?variant=play",
        )
    return data


def _newest_first(query):
    return query.order_by(Photo.taken_date.desc(), Photo.created_at.desc(), Photo.id)


def album_to_dict(db: Session, album: PhotoAlbum) -> dict[str, Any]:
    count = db.scalar(select(func.count(Photo.id)).where(Photo.album_id == album.id)) or 0
    covers = db.scalars(
        _newest_first(select(Photo).where(Photo.album_id == album.id)).limit(COVER_COUNT)
    ).all()
    return {
        "id": album.id,
        "name": album.name,
        "photo_count": count,
        "covers": [photo_to_dict(photo) for photo in covers],
        "created_at": album.created_at.isoformat(),
    }


def list_albums(db: Session) -> list[dict[str, Any]]:
    albums = db.scalars(select(PhotoAlbum).order_by(PhotoAlbum.created_at, PhotoAlbum.id)).all()
    return [album_to_dict(db, album) for album in albums]


def get_album(db: Session, album_id: str) -> PhotoAlbum:
    album = db.get(PhotoAlbum, album_id)
    if not album:
        raise DomainError("找不到相簿", 404, "album_not_found")
    return album


def get_album_by_name(db: Session, name: str) -> PhotoAlbum:
    album = db.scalar(select(PhotoAlbum).where(PhotoAlbum.name == name.strip()))
    if not album:
        raise DomainError(f"找不到相簿「{name.strip()}」", 404, "album_not_found")
    return album


def _commit_unique_name(db: Session) -> None:
    try:
        db.commit()
    except IntegrityError as exc:
        db.rollback()
        raise DomainError("已經有同名的相簿", 409, "album_exists") from exc


def create_album(db: Session, name: str) -> dict[str, Any]:
    album = PhotoAlbum(name=name)
    db.add(album)
    _commit_unique_name(db)
    return album_to_dict(db, album)


def rename_album(db: Session, album_id: str, name: str) -> dict[str, Any]:
    album = get_album(db, album_id)
    album.name = name
    _commit_unique_name(db)
    return album_to_dict(db, album)


def _file_keys(photo: Photo) -> tuple[str, list[str]]:
    return photo.id, [key for key in (photo.storage_key, photo.poster_key) if key]


def _remove_files(settings: Settings, rows: list[tuple[str, list[str]]]) -> None:
    """刪除原檔、影片封面與縮圖；rows 為 (photo_id, 檔案 key)，檔案已不在也不算錯。"""
    root = settings.media_dir.resolve()
    for photo_id, keys in rows:
        remove_variants(settings, photo_id)
        for key in keys:
            path = (settings.media_dir / key).resolve()
            try:
                path.relative_to(root)
                path.unlink(missing_ok=True)
            except ValueError:
                logger.warning("照片檔案不在媒體目錄內：%s", photo_id)
            except OSError:
                logger.warning("檔案使用中，稍後再刪：%s", photo_id)
                pending_delete.defer(settings, key)


def delete_album(db: Session, settings: Settings, album_id: str) -> None:
    album = get_album(db, album_id)
    rows = [_file_keys(photo) for photo in album.photos]
    db.delete(album)
    db.commit()
    _remove_files(settings, rows)
    try:
        (settings.media_dir / "gallery" / album_id).rmdir()
    except OSError:
        pass


def page_photos(db: Session, album_id: str, limit: int, offset: int) -> dict[str, Any]:
    get_album(db, album_id)
    query = _newest_first(select(Photo).where(Photo.album_id == album_id)).limit(limit)
    total = db.scalar(select(func.count(Photo.id)).where(Photo.album_id == album_id))
    return {
        "items": [photo_to_dict(photo) for photo in db.scalars(query.offset(offset)).all()],
        "total": total or 0,
    }


def delete_photos(db: Session, settings: Settings, ids: list[str]) -> int:
    photos = db.scalars(select(Photo).where(Photo.id.in_(set(ids)))).all()
    rows = [_file_keys(photo) for photo in photos]
    for photo in photos:
        db.delete(photo)
    db.commit()
    _remove_files(settings, rows)
    return len(rows)


def get_photo(db: Session, photo_id: str) -> Photo:
    photo = db.get(Photo, photo_id)
    if not photo:
        raise DomainError("找不到照片", 404, "photo_not_found")
    return photo


def _exif_date(image: Image.Image) -> date | None:
    """讀拍攝日期（EXIF DateTimeOriginal，退而求其次用 DateTime）；讀不到回傳 None。"""
    try:
        exif = image.getexif()
        raw = exif.get_ifd(ExifTags.IFD.Exif).get(ExifTags.Base.DateTimeOriginal)
        raw = raw or exif.get(ExifTags.Base.DateTime)
        if not raw:
            return None
        return datetime.strptime(str(raw).strip()[:19], "%Y:%m:%d %H:%M:%S").date()
    except (ValueError, OSError, KeyError, AttributeError):
        return None


def _inspect_image(data: bytes, declared: str | None) -> tuple[date | None, str]:
    """驗證圖片內容，回傳 EXIF 拍攝日期與圖片格式（MIME）；不改動圖片本身。"""
    try:
        with Image.open(io.BytesIO(data)) as image:
            image.verify()
        # verify() 之後要重開才能讀尺寸與 EXIF。
        with Image.open(io.BytesIO(data)) as image:
            width, height = image.size
            taken = _exif_date(image)
            sniffed = FORMAT_TO_TYPE.get(image.format or "")
    except Exception as exc:
        raise DomainError("圖片內容無法驗證", 422, "invalid_media") from exc
    mime = declared if declared in ALLOWED_TYPES else sniffed
    if mime is None:
        raise DomainError("只接受 JPG、PNG 或 WebP 圖片", 422, "invalid_media_type")
    if width > MAX_PIXELS or height > MAX_PIXELS:
        raise DomainError("圖片尺寸不可超過 8000px", 422, "media_dimensions")
    return taken, mime


async def read_upload(file: UploadFile) -> tuple[bytes, date | None, str]:
    """驗證單張上傳圖片，回傳原始內容、EXIF 拍攝日期與圖片格式（MIME）。

    圖片以原始位元組存檔，不重新編碼、不縮小。解碼驗證放到執行緒池，
    同時有多張上傳時才不會互相卡住事件迴圈。
    """
    declared = file.content_type
    if declared not in ALLOWED_TYPES and declared not in UNLABELED_TYPES:
        raise DomainError("只接受 JPG、PNG 或 WebP 圖片", 422, "invalid_media_type")
    data = await file.read()
    taken, mime = await run_in_threadpool(_inspect_image, data, declared)
    return data, taken, mime


def _store_file(destination: Path, data: bytes) -> None:
    destination.parent.mkdir(parents=True, exist_ok=True)
    destination.write_bytes(data)


def _already_stored(db: Session, settings: Settings, photo: Photo) -> bool:
    """同一相簿裡是否已經有內容完全相同的檔案（先比大小，再逐位元組比對）。"""
    same_size = select(Photo.storage_key).where(
        Photo.album_id == photo.album_id, Photo.size_bytes == photo.size_bytes
    )
    return has_identical_file(
        settings.media_dir / photo.storage_key,
        (settings.media_dir / key for key in db.scalars(same_size).all()),
    )


def commit_new_photos(db: Session, settings: Settings, photos: list[Photo]) -> list[Photo]:
    """寫入照片紀錄並回傳真正新增的那些；重複的檔案刪掉，不建立紀錄。"""
    with _commit_lock:
        added = []
        for photo in photos:
            if _already_stored(db, settings, photo):
                for key in _file_keys(photo)[1]:
                    (settings.media_dir / key).unlink(missing_ok=True)
                continue
            db.add(photo)
            db.flush()
            added.append(photo)
        db.commit()
    return added


async def add_photos(
    db: Session, settings: Settings, album_id: str, files: list[UploadFile]
) -> tuple[list[Photo], list[Path], int]:
    """寫入檔案並建立照片紀錄；任何一張失敗就整批還原。

    回傳新增的照片、它們的原檔路徑，以及因為相簿裡已經有而略過的張數。
    """
    album = get_album(db, album_id)
    if len(files) > MAX_FILES_PER_UPLOAD:
        raise DomainError(f"一次最多上傳 {MAX_FILES_PER_UPLOAD} 張", 422, "too_many_files")
    created: list[Path] = []
    photos: list[Photo] = []
    try:
        for file in files:
            data, taken, mime = await read_upload(file)
            photo_id = str(uuid.uuid4())
            storage_key = f"gallery/{album.id}/{photo_id}{ALLOWED_TYPES[mime]}"
            destination = settings.media_dir / storage_key
            created.append(destination)
            await run_in_threadpool(_store_file, destination, data)
            photos.append(
                Photo(
                    id=photo_id,
                    album_id=album.id,
                    storage_key=storage_key,
                    original_name=Path(file.filename or "image").name,
                    mime_type=mime,
                    size_bytes=len(data),
                    taken_date=taken or date.today(),
                )
            )
        added = await run_in_threadpool(commit_new_photos, db, settings, photos)
    except Exception:
        db.rollback()
        for path in created:
            path.unlink(missing_ok=True)
        raise
    paths = [settings.media_dir / photo.storage_key for photo in added]
    return added, paths, len(photos) - len(added)
