from __future__ import annotations

import logging
import sqlite3
from contextlib import asynccontextmanager, closing
from pathlib import Path
from threading import Event, Thread

from fastapi import FastAPI, Request
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from sqlalchemy import func, select
from sqlalchemy.orm import Session
from starlette.middleware.gzip import GZipMiddleware

from .api.gallery_routes import router as gallery_router
from .api.routes import router as api_router
from .core.config import Settings, get_settings
from .core.errors import DomainError, domain_error_handler
from .db.migrate import upgrade_database
from .db.models import Photo, PortfolioMedia
from .db.session import get_engine
from .infrastructure.files import adopt_old_markers, purge_marked_files
from .infrastructure.images import backfill_variants, cancel_queued_variants
from .infrastructure.storage import RequestGuard, RequestRejected, request_rejected_handler
from .video_uploads import cleanup_stale, recover_interrupted

logger = logging.getLogger(__name__)
PURGE_EVERY_SECONDS = 60


def _maintain(settings: Settings, media: list, stop: Event) -> None:
    """背景工作：補產縮圖，並定期重試上次刪不掉的照片檔案。"""

    def purge() -> None:
        try:
            with Session(get_engine()) as db:
                purge_marked_files(db, settings)
        except Exception:
            logger.warning("清理待刪檔案失敗，稍後再試", exc_info=True)

    purge()
    backfill_variants(settings, media, stop)
    while not stop.wait(PURGE_EVERY_SECONDS):
        purge()


@asynccontextmanager
async def lifespan(_: FastAPI):
    settings = get_settings()
    settings.resolved_data_dir.mkdir(parents=True, exist_ok=True)
    settings.media_dir.mkdir(parents=True, exist_ok=True)
    upgrade_database()
    with Session(get_engine()) as db:
        adopt_old_markers(db, settings)
        recover_interrupted(db, settings)
        cleanup_stale(settings)
        media = [
            *db.execute(select(PortfolioMedia.id, PortfolioMedia.storage_key)).all(),
            # 影片的縮圖來源是封面圖，不是影片本身。
            *db.execute(select(Photo.id, func.coalesce(Photo.poster_key, Photo.storage_key))).all(),
        ]
    stop = Event()
    worker = Thread(target=_maintain, args=(settings, media, stop), daemon=True)
    worker.start()
    try:
        yield
    finally:
        stop.set()
        cancel_queued_variants()
        worker.join(timeout=10)


class HashedAssets(StaticFiles):
    """Vite 產出的 index-* 檔名含內容雜湊，可長期快取；固定檔名的圖片只快取一天。"""

    async def get_response(self, path: str, scope):
        response = await super().get_response(path, scope)
        if response.status_code in (200, 304):
            response.headers["Cache-Control"] = (
                "public, max-age=31536000, immutable"
                if path.startswith("index-")
                else "public, max-age=86400"
            )
        return response


def create_app() -> FastAPI:
    app = FastAPI(title="Flowfolio API", version="0.1.0", lifespan=lifespan)
    app.add_exception_handler(DomainError, domain_error_handler)
    app.add_exception_handler(RequestRejected, request_rejected_handler)
    app.include_router(api_router)
    app.include_router(gallery_router)
    # 圖片與 ZIP 類型會自動略過，只壓縮 JSON、JS、CSS 等文字內容。
    app.add_middleware(GZipMiddleware, minimum_size=1024, compresslevel=4)
    app.add_middleware(RequestGuard)

    @app.get("/health")
    def health():
        about = {"service": "flowfolio", "version": "0.1.0"}
        try:
            # 唯讀開啟並真的讀一次，資料庫不見或損壞時監控才看得出來。
            uri = f"{get_settings().database_path.as_uri()}?mode=ro"
            with closing(sqlite3.connect(uri, uri=True, timeout=2)) as db:
                db.execute("SELECT 1 FROM work_records LIMIT 1").fetchone()
        except sqlite3.Error:
            logger.exception("健康檢查無法讀取資料庫")
            error = {"code": "database_unavailable", "message": "資料庫無法讀取"}
            return JSONResponse({"status": "error", **about, "error": error}, status_code=503)
        return {"status": "ok", **about}

    frontend_dist = Path(__file__).resolve().parents[2] / "frontend" / "dist"
    assets = frontend_dist / "assets"
    if assets.is_dir():
        app.mount("/assets", HashedAssets(directory=assets), name="assets")

    @app.get("/{path:path}")
    async def frontend(path: str, _: Request):
        if path.startswith("api/") or path == "health":
            return HTMLResponse("找不到路徑", status_code=404)
        if frontend_dist.is_dir():
            candidate = (frontend_dist / path).resolve()
            try:
                candidate.relative_to(frontend_dist.resolve())
            except ValueError:
                return HTMLResponse("找不到路徑", status_code=404)
            if candidate.is_file() and candidate.name != "index.html":
                return FileResponse(candidate)
            index = frontend_dist / "index.html"
            if index.is_file():
                return FileResponse(index, headers={"Cache-Control": "no-cache"})
        return HTMLResponse(
            (
                "<h1>Flowfolio 前端尚未建置</h1>"
                "<p>請先執行 <code>npm install</code> 與 <code>npm run build</code>。</p>"
            ),
            status_code=503,
        )

    return app


app = create_app()
