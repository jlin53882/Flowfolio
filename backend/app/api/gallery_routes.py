"""照片庫 API：相簿、照片清單、上傳與取圖。"""

from __future__ import annotations

from pathlib import Path
from typing import Literal

from fastapi import APIRouter, BackgroundTasks, Depends, File, Form, Query, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse, Response
from sqlalchemy.orm import Session

from ..core.config import Settings, get_settings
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
from ..schemas import AlbumWrite, PhotoDelete, VideoUploadCreate
from ..video_uploads import (
    append_chunk,
    cancel_upload,
    capability,
    complete_upload,
    create_upload,
    require_allowed,
    upload_status,
)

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


@router.get("/video-upload")
def read_video_capability(request: Request):
    """目前這個連線能不能傳影片，以及單支上限。"""
    return JSONResponse(capability(request, get_settings()))


@router.post("/albums/{album_id}/video-uploads", status_code=201)
def start_video_upload(
    album_id: str, payload: VideoUploadCreate, request: Request, db: Session = Depends(get_db)
):
    settings = get_settings()
    require_allowed(request, settings)
    return create_upload(db, settings, album_id, payload.filename, payload.size)


@router.get("/video-uploads/{upload_id}")
def read_video_upload(upload_id: str, request: Request):
    settings = get_settings()
    require_allowed(request, settings)
    return JSONResponse(upload_status(settings, upload_id))


@router.put("/video-uploads/{upload_id}")
async def write_video_chunk(upload_id: str, request: Request, offset: int = Query(ge=0)):
    """請求本文就是原始位元組，從 offset 接上。"""
    settings = get_settings()
    require_allowed(request, settings)
    return await append_chunk(settings, upload_id, offset, request.stream())


@router.post("/video-uploads/{upload_id}/complete", status_code=201)
def finish_video_upload(upload_id: str, request: Request, db: Session = Depends(get_db)):
    settings = get_settings()
    require_allowed(request, settings)
    return complete_upload(db, settings, upload_id)


@router.delete("/video-uploads/{upload_id}", status_code=204)
def abort_video_upload(upload_id: str, request: Request):
    settings = get_settings()
    require_allowed(request, settings)
    cancel_upload(settings, upload_id)
    return Response(status_code=204)


@router.post("/photos/delete")
def remove_photos(payload: PhotoDelete, db: Session = Depends(get_db)):
    return {"deleted": delete_photos(db, get_settings(), payload.ids)}


@router.get("/photos/{photo_id}/file")
def read_photo_file(
    photo_id: str,
    variant: Literal["thumb", "card", "view", "play"] | None = None,
    db: Session = Depends(get_db),
):
    photo = get_photo(db, photo_id)
    settings = get_settings()
    path = _media_file(settings, photo.storage_key)
    # 同一個照片 ID 的內容不會改變，瀏覽器可直接沿用快取。
    headers = {
        "Cache-Control": "private, max-age=31536000, immutable",
        "X-Content-Type-Options": "nosniff",
    }
    is_video = photo.kind == "video"
    if variant == "play":
        # MOV 和 MP4 是同一種容器；標成 MP4 各家瀏覽器才都願意試著播。不帶檔名＝直接播放。
        media_type = "video/mp4" if is_video else photo.mime_type
        return FileResponse(path, media_type=media_type, headers=headers)
    if variant:
        source = _media_file(settings, photo.poster_key) if is_video else path
        if ensure_variants(settings, photo.id, source):
            return FileResponse(
                variant_path(settings, photo.id, variant), media_type="image/webp", headers=headers
            )
        if is_video:
            return FileResponse(source, media_type="image/jpeg", headers=headers)
    return FileResponse(
        path, media_type=photo.mime_type, filename=photo.original_name, headers=headers
    )


def _media_file(settings: Settings, key: str) -> Path:
    path = (settings.media_dir / key).resolve()
    try:
        path.relative_to(settings.media_dir.resolve())
    except ValueError as exc:
        raise DomainError("圖片路徑不合法", 400, "invalid_media_path") from exc
    if not path.is_file():
        raise DomainError("圖片檔案不存在", 404, "media_missing")
    return path
