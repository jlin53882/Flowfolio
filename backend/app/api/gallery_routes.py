"""照片庫 API：相簿、照片清單、上傳與取圖。"""

from __future__ import annotations

from typing import Literal

from fastapi import APIRouter, Depends, File, Form, Query, Request, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse, Response
from sqlalchemy.orm import Session

from ..core.config import get_settings
from ..db.session import get_db
from ..gallery import (
    add_photos,
    album_to_dict,
    count_photos,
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
from .image_response import image_response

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
    album: str = Form(min_length=1, max_length=100),
    files: list[UploadFile] = File(...),
    db: Session = Depends(get_db),
):
    """依相簿名稱上傳（iOS 捷徑用）；檔案沒標明格式時改看內容判斷。"""
    target = await run_in_threadpool(get_album_by_name, db, album)
    album_id, name = target.id, target.name
    photos, skipped = await add_photos(db, get_settings(), album_id, files)
    return {
        "album": name,
        "added": len(photos),
        "skipped": skipped,
        "photo_count": await run_in_threadpool(count_photos, db, album_id),
    }


@router.post("/albums", status_code=201)
def add_album(payload: AlbumWrite, db: Session = Depends(get_db)):
    return create_album(db, payload.name)


@router.patch("/albums/{album_id}")
def edit_album(album_id: str, payload: AlbumWrite, db: Session = Depends(get_db)):
    return rename_album(db, album_id, payload.name)


@router.delete("/albums/{album_id}", status_code=204)
def remove_album(
    album_id: str,
    expected_version: str | None = Query(default=None, max_length=100),
    db: Session = Depends(get_db),
):
    delete_album(db, get_settings(), album_id, expected_version)
    return Response(status_code=204)


@router.get("/albums/{album_id}/photos")
def read_photos(
    album_id: str,
    limit: int = Query(default=60, ge=1, le=500),
    offset: int = Query(default=0, ge=0, le=1_000_000_000),
    db: Session = Depends(get_db),
):
    return JSONResponse(page_photos(db, album_id, limit, offset))


@router.post("/albums/{album_id}/photos", status_code=201)
async def upload_photos(
    album_id: str,
    files: list[UploadFile] = File(...),
    db: Session = Depends(get_db),
):
    photos, skipped = await add_photos(db, get_settings(), album_id, files)
    album = await run_in_threadpool(lambda: album_to_dict(db, get_album(db, album_id)))
    return {
        "added": [photo_to_dict(photo) for photo in photos],
        "skipped": skipped,
        "album": album,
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
async def read_photo_file(
    photo_id: str,
    variant: Literal["thumb", "card", "view", "play"] | None = None,
    db: Session = Depends(get_db),
):
    return await image_response(db, get_photo, photo_id, variant)
