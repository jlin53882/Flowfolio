"""磁碟空間檢查，以及請求大小的防護。"""

from __future__ import annotations

import shutil
import tempfile
from pathlib import Path

from starlette.datastructures import Headers
from starlette.exceptions import HTTPException
from starlette.requests import Request
from starlette.responses import JSONResponse

from ..core.config import get_settings
from ..core.errors import DomainError

# 網站公開且沒有登入：一律替系統留下這麼多空間，上傳或備份都不能用到。
MIN_FREE_BYTES = 2 * 1024**3
# 表單以外的請求（JSON）都很小；超過這個大小不可能是正常操作。
MAX_JSON_BYTES = 2 * 1024**2
# 影片分段上傳的本文是原始位元組，邊收邊寫入；每段大小由 video_uploads 檢查。
VIDEO_CHUNKS = "/api/v1/gallery/video-uploads/"
CHECK_EVERY_BYTES = 16 * 1024**2


class RequestRejected(HTTPException):
    """讀取請求內容時中止；FastAPI 只會原樣放行 HTTPException。"""


async def request_rejected_handler(_: Request, exc: RequestRejected) -> JSONResponse:
    code = "storage_full" if exc.status_code == 507 else "request_too_large"
    return JSONResponse(
        status_code=exc.status_code, content={"error": {"code": code, "message": exc.detail}}
    )


def _existing(directory: Path) -> Path:
    """目錄可能還沒建立，往上找到存在的那一層。"""
    while not directory.exists() and directory != directory.parent:
        directory = directory.parent
    return directory


def has_free_space(directory: Path, needed: int = 0) -> bool:
    directory = _existing(directory)
    return shutil.disk_usage(directory).free - needed >= MIN_FREE_BYTES


def ensure_free_space(directory: Path, needed: int = 0) -> None:
    if not has_free_space(directory, needed):
        raise DomainError("磁碟空間不足，請先清出空間再試", 507, "storage_full")


# 正在接收的每個上傳還會用到多少空間（暫存, 正式存檔）。
# 所有上傳一起算，才不會各自檢查都通過、合起來卻塞滿磁碟。
# 只在事件迴圈裡讀寫，不需要鎖。
_reserved: dict[object, tuple[int, int]] = {}


def _uploads_fit() -> bool:
    """上傳內容先暫存在系統暫存目錄，再複製到資料目錄；同一顆磁碟時要留兩份的空間。"""
    temporary = _existing(Path(tempfile.gettempdir()))
    media = _existing(get_settings().media_dir)
    incoming = sum(row[0] for row in _reserved.values())
    stored = sum(row[1] for row in _reserved.values())
    if temporary.stat().st_dev == media.stat().st_dev:
        return has_free_space(media, incoming + stored)
    return has_free_space(temporary, incoming) and has_free_space(media, stored)


class RequestGuard:
    """邊收邊檢查請求大小：JSON 有上限，上傳檔案不可用完磁碟。"""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        is_chunk = scope.get("method") == "PUT" and scope["path"].startswith(VIDEO_CHUNKS)
        if scope["type"] != "http" or is_chunk:
            await self.app(scope, receive, send)
            return
        headers = Headers(scope=scope)
        is_upload = headers.get("content-type", "").lower().startswith("multipart/form-data")
        length = headers.get("content-length", "")
        declared = int(length) if length.isascii() and length.isdigit() else 0
        received = 0
        next_check = 0
        upload = object()

        def check() -> None:
            nonlocal next_check
            if not is_upload:
                if max(declared, received) > MAX_JSON_BYTES:
                    raise RequestRejected(413, "請求內容太大")
                return
            size = max(declared, received)
            _reserved[upload] = (size - received, size)
            if received < next_check:
                return
            next_check = received + CHECK_EVERY_BYTES
            if not _uploads_fit():
                raise RequestRejected(507, "磁碟空間不足，請先清出空間再試")

        async def guarded_receive():
            nonlocal received
            if received == 0:
                check()
            message = await receive()
            if message["type"] == "http.request":
                received += len(message.get("body", b""))
                check()
            return message

        try:
            await self.app(scope, guarded_receive, send)
        finally:
            _reserved.pop(upload, None)
