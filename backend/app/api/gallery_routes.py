"""照片庫 API：相簿、照片清單、上傳與取圖。"""

from __future__ import annotations

from typing import Literal

from fastapi import APIRouter, BackgroundTasks, Depends, File, Form, Query, UploadFile
from fastapi.responses import FileResponse, JSONResponse, Response
from sqlalchemy.orm import Session

from ..core.config import get_settings
from ..core.errors import DomainError
from ..db.session import get_db
from ..gallery import (
    add_photos,
    album_to_dict,
    create_album,
    delete_album,
    delete_photos,
    get_album,
    get_album_by_name,
    get_photo,
    list_albums,
    page_photos,
    photo_to_dict,
    rename_album,
)
from ..infrastructure.images import ensure_variants, variant_path
from ..schemas import AlbumWrite, PhotoDelete

router = APIRouter(prefix="/api/v1/gallery")


@router.get("/albums")
def read_albums(db: Session = Depends(get_db)):
    return JSONResponse(list_albums(db))


@router.get("/album-names")
def read_album_names(db: Session = Depends(get_db)):
    """只回相簿名稱清單，給 iOS 捷徑之類的簡單用戶端挑選相簿。"""
    return JSONResponse([album["name"] for album in list_albums(db)])


@router.post("/upload", status_code=201)
async def upload_by_album_name(
    background: BackgroundTasks,
    album: str = Form(min_length=1, max_length=100),
    files: list[UploadFile] = File(...),
    db: Session = Depends(get_db),
):
    """依相簿名稱上傳（iOS 捷徑用）；檔案沒標明格式時改看內容判斷。"""
    settings = get_settings()
    target = get_album_by_name(db, album)
    photos, paths, skipped = await add_photos(db, settings, target.id, files)
    for photo, path in zip(photos, paths, strict=True):
        background.add_task(ensure_variants, settings, photo.id, path)
    return {
        "album": target.name,
        "added": len(photos),
        "skipped": skipped,
        "photo_count": album_to_dict(db, target)["photo_count"],
    }


@router.post("/albums", status_code=201)
def add_album(payload: AlbumWrite, db: Session = Depends(get_db)):
    return create_album(db, payload.name)


@router.patch("/albums/{album_id}")
def edit_album(album_id: str, payload: AlbumWrite, db: Session = Depends(get_db)):
    return rename_album(db, album_id, payload.name)


@router.delete("/albums/{album_id}", status_code=204)
def remove_album(album_id: str, db: Session = Depends(get_db)):
    delete_album(db, get_settings(), album_id)
    return Response(status_code=204)


@router.get("/albums/{album_id}/photos")
def read_photos(
    album_id: str,
    limit: int = Query(default=60, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
    db: Session = Depends(get_db),
):
    return JSONResponse(page_photos(db, album_id, limit, offset))


@router.post("/albums/{album_id}/photos", status_code=201)
async def upload_photos(
    album_id: str,
    background: BackgroundTasks,
    files: list[UploadFile] = File(...),
    db: Session = Depends(get_db),
):
    settings = get_settings()
    photos, paths, skipped = await add_photos(db, settings, album_id, files)
    for photo, path in zip(photos, paths, strict=True):
        background.add_task(ensure_variants, settings, photo.id, path)
    return {
        "added": [photo_to_dict(photo) for photo in photos],
        "skipped": skipped,
        "album": album_to_dict(db, get_album(db, album_id)),
    }


@router.post("/photos/delete")
def remove_photos(payload: PhotoDelete, db: Session = Depends(get_db)):
    return {"deleted": delete_photos(db, get_settings(), payload.ids)}


@router.get("/photos/{photo_id}/file")
def read_photo_file(
    photo_id: str,
    variant: Literal["thumb", "card", "view"] | None = None,
    db: Session = Depends(get_db),
):
    photo = get_photo(db, photo_id)
    settings = get_settings()
    path = (settings.media_dir / photo.storage_key).resolve()
    try:
        path.relative_to(settings.media_dir.resolve())
    except ValueError as exc:
        raise DomainError("圖片路徑不合法", 400, "invalid_media_path") from exc
    if not path.is_file():
        raise DomainError("圖片檔案不存在", 404, "media_missing")
    # 同一個照片 ID 的內容不會改變，瀏覽器可直接沿用快取。
    headers = {"Cache-Control": "private, max-age=31536000, immutable"}
    if variant and ensure_variants(settings, photo.id, path):
        return FileResponse(
            variant_path(settings, photo.id, variant), media_type="image/webp", headers=headers
        )
    return FileResponse(
        path, media_type=photo.mime_type, filename=photo.original_name, headers=headers
    )
