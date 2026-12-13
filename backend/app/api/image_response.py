"""回傳原圖或縮圖（照片庫與作品集共用）。"""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from pathlib import Path

from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse
from sqlalchemy.orm import Session

from ..core.config import get_settings
from ..core.errors import DomainError
from ..db.models import Photo, PortfolioMedia
from ..infrastructure.images import has_variants, request_variants, variant_path


async def image_response(
    db: Session,
    load: Callable[[Session, str], Photo | PortfolioMedia],
    image_id: str,
    variant: str | None,
) -> FileResponse:
    settings = get_settings()

    def find() -> tuple[Photo | PortfolioMedia, Path, bool]:
        row = load(db, image_id)
        path = (settings.media_dir / row.storage_key).resolve()
        db.close()  # 縮圖可能要排隊，等待期間不占用資料庫連線
        try:
            path.relative_to(settings.media_dir.resolve())
        except ValueError as exc:
            raise DomainError("圖片路徑不合法", 400, "invalid_media_path") from exc
        if not path.is_file():
            raise DomainError("圖片檔案不存在", 404, "media_missing")
        return row, path, bool(variant) and has_variants(settings, image_id)

    row, path, ready = await run_in_threadpool(find)
    if variant and not ready:
        # 同一張縮圖可能有好幾個請求在等，其中一個中斷時不可取消整件工作。
        future = asyncio.wrap_future(request_variants(settings, image_id, path))
        ready = await asyncio.shield(future)
        if not ready and not path.is_file():  # 排隊期間照片被刪除
            raise DomainError("圖片檔案不存在", 404, "media_missing")
    # 同一個圖片 ID 的內容不會改變，瀏覽器可直接沿用快取；縮圖產生失敗改用原圖時除外。
    cache = "private, max-age=31536000, immutable" if ready or not variant else "no-store"
    headers = {"Cache-Control": cache}
    if variant and ready:
        return FileResponse(
            variant_path(settings, image_id, variant), media_type="image/webp", headers=headers
        )
    return FileResponse(path, media_type=row.mime_type, filename=row.original_name, headers=headers)
