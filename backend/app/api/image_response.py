"""回傳原圖或縮圖（照片庫與作品集共用）。"""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from pathlib import Path

from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse, JSONResponse
from sqlalchemy.orm import Session

from ..core.config import get_settings
from ..core.errors import DomainError
from ..db.models import Photo, PortfolioMedia
from ..infrastructure.heif import HEIF_MIMES
from ..infrastructure.images import VARIANT_SIZES, has_variants, request_variants, variant_path

PREVIEW_MESSAGE = "預覽圖暫時無法產生，原檔仍可下載"
IMMUTABLE = "private, max-age=31536000, immutable"


def _headers(cache: str) -> dict[str, str]:
    return {"Cache-Control": cache, "X-Content-Type-Options": "nosniff"}


async def image_response(
    db: Session,
    load: Callable[[Session, str], Photo | PortfolioMedia],
    image_id: str,
    variant: str | None,
) -> FileResponse:
    settings = get_settings()

    def find() -> tuple[Photo | PortfolioMedia, Path, bool]:
        row = load(db, image_id)
        # 影片的縮圖由封面圖產生；播放和下載才用影片本身。
        poster = getattr(row, "poster_key", None) if variant in VARIANT_SIZES else None
        path = (settings.media_dir / (poster or row.storage_key)).resolve()
        db.close()  # 縮圖可能要排隊，等待期間不占用資料庫連線
        try:
            path.relative_to(settings.media_dir.resolve())
        except ValueError as exc:
            raise DomainError("圖片路徑不合法", 400, "invalid_media_path") from exc
        if not path.is_file():
            raise DomainError("圖片檔案不存在", 404, "media_missing")
        return row, path, variant in VARIANT_SIZES and has_variants(settings, image_id)

    row, path, ready = await run_in_threadpool(find)
    is_video = getattr(row, "kind", None) == "video"
    if variant == "play" and not is_video and row.mime_type in HEIF_MIMES:
        variant = None  # 瀏覽器多半播不了 HEIC，不內嵌回傳；一律當成原檔下載
    if variant == "play":
        # MOV 和 MP4 是同一種容器；標成 MP4 各家瀏覽器才都願意試著播。不帶檔名＝直接播放。
        media_type = "video/mp4" if is_video else row.mime_type
        return FileResponse(path, media_type=media_type, headers=_headers(IMMUTABLE))
    if variant and not ready:
        # 同一張縮圖可能有好幾個請求在等，其中一個中斷時不可取消整件工作。
        future = asyncio.wrap_future(request_variants(settings, image_id, path))
        ready = await asyncio.shield(future)
        if not ready and not path.is_file():  # 排隊期間照片被刪除
            raise DomainError("圖片檔案不存在", 404, "media_missing")
    if variant and not ready and row.mime_type in HEIF_MIMES:
        # 瀏覽器多半打不開 HEIC，不能拿原檔當預覽；原檔仍可下載。
        return JSONResponse(
            status_code=503,
            content={"error": {"code": "preview_unavailable", "message": PREVIEW_MESSAGE}},
            headers=_headers("no-store"),
        )
    # 同一個圖片 ID 的內容不會改變，瀏覽器可直接沿用快取；縮圖產生失敗改用原圖時除外。
    headers = _headers(IMMUTABLE if ready or not variant else "no-store")
    if variant and ready:
        return FileResponse(
            variant_path(settings, image_id, variant), media_type="image/webp", headers=headers
        )
    if variant and is_video:
        return FileResponse(path, media_type="image/jpeg", headers=headers)
    return FileResponse(path, media_type=row.mime_type, filename=row.original_name, headers=headers)
