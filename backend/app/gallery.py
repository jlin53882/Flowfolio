"""照片庫：相簿與照片的資料存取。

照片放在 data/media/gallery/<相簿 ID>/ 底下，縮圖沿用作品圖片的衍生檔機制
（以照片 ID 命名，和作品圖片的 ID 不會相撞）。
"""

from __future__ import annotations

import threading
from collections.abc import Iterable
from datetime import date
from typing import Any

from fastapi import UploadFile
from fastapi.concurrency import run_in_threadpool
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from .core.config import Settings
from .core.errors import DomainError
from .db.models import Photo, PhotoAlbum
from .infrastructure.files import (
    discard_files,
    mark_for_deletion,
    purge_marked_files,
    split_identical,
)
from .infrastructure.images import request_variants
from .infrastructure.uploads import store_images

MAX_FILES_PER_UPLOAD = 50
COVER_COUNT = 6

# 照片紀錄的新增與刪除一次只做一個：斷線重試不會存成兩張，刪相簿時也不會漏掉剛傳完的照片。
_write_lock = threading.Lock()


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


def count_photos(db: Session, album_id: str) -> int:
    return db.scalar(select(func.count(Photo.id)).where(Photo.album_id == album_id)) or 0


def album_version(db: Session, album_id: str) -> str:
    """相簿內容有增減就會不同：少了照片張數會變，換成別張則最新的建立時間會變。"""
    count, newest = db.execute(
        select(func.count(Photo.id), func.max(Photo.created_at)).where(Photo.album_id == album_id)
    ).one()
    return f"{count}-{newest.isoformat() if newest else ''}"


def album_to_dict(db: Session, album: PhotoAlbum) -> dict[str, Any]:
    count = count_photos(db, album.id)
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


def _files(photos: Iterable[Photo]) -> list[tuple[str, str]]:
    """(照片 ID, 檔案 key)：原檔，影片還有封面圖。"""
    return [
        (photo.id, key) for photo in photos for key in (photo.storage_key, photo.poster_key) if key
    ]


def delete_album(
    db: Session, settings: Settings, album_id: str, expected_version: str | None
) -> None:
    """刪除相簿與全部內容；expected_version 是使用者看過的內容版本，沒有提供或和現況不同就不刪。"""
    with _write_lock:
        album = get_album(db, album_id)
        photos = db.scalars(select(Photo).where(Photo.album_id == album_id)).all()
        if expected_version is None:  # 更新前就開著的舊頁面
            raise DomainError("頁面已更新，請重新整理後再刪除相簿", 409, "album_changed")
        if expected_version != album_version(db, album_id):
            unit = "個項目" if any(photo.kind == "video" for photo in photos) else "張照片"
            raise DomainError(
                f"相簿內容剛才有變動，現在有 {len(photos)} {unit}，請重新確認",
                409,
                "album_changed",
            )
        mark_for_deletion(db, _files(photos))
        db.delete(album)
        db.commit()
    purge_marked_files(db, settings)


def page_photos(db: Session, album_id: str, limit: int, offset: int) -> dict[str, Any]:
    get_album(db, album_id)
    query = _newest_first(select(Photo).where(Photo.album_id == album_id)).limit(limit)
    return {
        "items": [photo_to_dict(photo) for photo in db.scalars(query.offset(offset)).all()],
        "total": count_photos(db, album_id),
        "version": album_version(db, album_id),
    }


def delete_photos(db: Session, settings: Settings, ids: list[str]) -> int:
    with _write_lock:
        photos = db.scalars(select(Photo).where(Photo.id.in_(set(ids)))).all()
        mark_for_deletion(db, _files(photos))
        for photo in photos:
            db.delete(photo)
        db.commit()
    purge_marked_files(db, settings)
    return len(photos)


def export_albums(db: Session) -> list[dict[str, Any]]:
    """匯出用：每本相簿與全部照片的資料（不含圖片檔本身）。"""
    albums = db.scalars(select(PhotoAlbum).order_by(PhotoAlbum.created_at, PhotoAlbum.id)).all()
    return [
        {
            "id": album.id,
            "name": album.name,
            "created_at": album.created_at.isoformat(),
            "photos": [
                {**photo_to_dict(photo), "created_at": photo.created_at.isoformat()}
                for photo in db.scalars(
                    _newest_first(select(Photo).where(Photo.album_id == album.id))
                )
            ],
        }
        for album in albums
    ]


def get_photo(db: Session, photo_id: str) -> Photo:
    photo = db.get(Photo, photo_id)
    if not photo:
        raise DomainError("找不到照片", 404, "photo_not_found")
    return photo


def commit_new_photos(
    db: Session, settings: Settings, album_id: str, photos: list[Photo]
) -> list[Photo]:
    """寫入照片紀錄並回傳真正新增的那些；重複的檔案刪掉，不建立紀錄。"""

    def stored_keys(size: int) -> list[str]:
        same_size = select(Photo.storage_key).where(
            Photo.album_id == album_id, Photo.size_bytes == size
        )
        return list(db.scalars(same_size))

    with _write_lock:
        # 上傳期間相簿可能已被刪除；刪除也用同一把鎖，這裡確認過就不會再消失。
        _require_album(db, album_id)
        added, repeated = split_identical(settings.media_dir, photos, stored_keys)
        db.add_all(added)
        db.commit()
    discard_files(settings.media_dir / key for _, key in _files(repeated))
    return added


def _require_album(db: Session, album_id: str) -> None:
    if not db.scalar(select(PhotoAlbum.id).where(PhotoAlbum.id == album_id)):
        raise DomainError("找不到相簿", 404, "album_not_found")


async def add_photos(
    db: Session, settings: Settings, album_id: str, files: list[UploadFile]
) -> tuple[list[Photo], int]:
    """寫入檔案並建立照片紀錄；任何一張失敗就整批還原。

    回傳新增的照片，以及因為相簿裡已經有而略過的張數。
    """
    if len(files) > MAX_FILES_PER_UPLOAD:
        raise DomainError(f"一次最多上傳 {MAX_FILES_PER_UPLOAD} 張", 422, "too_many_files")
    await run_in_threadpool(_require_album, db, album_id)
    # 驗證和存檔可能要等很久，期間不占用資料庫連線。
    await run_in_threadpool(db.rollback)
    images = await store_images(settings, f"gallery/{album_id}", files)
    photos = [
        Photo(
            id=image.id,
            album_id=album_id,
            storage_key=image.storage_key,
            original_name=image.original_name,
            mime_type=image.mime_type,
            size_bytes=image.size_bytes,
            taken_date=image.taken or date.today(),
        )
        for image in images
    ]
    try:
        added = await run_in_threadpool(commit_new_photos, db, settings, album_id, photos)
    except Exception:
        discard_files(image.path for image in images)
        raise
    for photo in added:
        request_variants(settings, photo.id, settings.media_dir / photo.storage_key)
    return added, len(photos) - len(added)
