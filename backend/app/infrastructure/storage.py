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
CHECK_EVERY_BYTES = 16 * 1024**2


class RequestRejected(HTTPException):
    """讀取請求內容時中止；FastAPI 只會原樣放行 HTTPException。"""


async def request_rejected_handler(_: Request, exc: RequestRejected) -> JSONResponse:
    code = "storage_full" if exc.status_code == 507 else "request_too_large"
    return JSONResponse(
        status_code=exc.status_code, content={"error": {"code": code, "message": exc.detail}}
    )


def has_free_space(directory: Path, needed: int = 0) -> bool:
    # 目錄可能還沒建立，往上找到存在的那一層。
    while not directory.exists() and directory != directory.parent:
        directory = directory.parent
    return shutil.disk_usage(directory).free - needed >= MIN_FREE_BYTES


def ensure_free_space(directory: Path, needed: int = 0) -> None:
    if not has_free_space(directory, needed):
        raise DomainError("磁碟空間不足，請先清出空間再試", 507, "storage_full")


class RequestGuard:
    """邊收邊檢查請求大小：JSON 有上限，上傳檔案不可用完磁碟。"""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        headers = Headers(scope=scope)
        is_upload = headers.get("content-type", "").lower().startswith("multipart/form-data")
        received = 0
        checked = None

        def check(size: int) -> None:
            nonlocal checked
            if not is_upload:
                if size > MAX_JSON_BYTES:
                    raise RequestRejected(413, "請求內容太大")
                return
            if checked is not None and size - checked < CHECK_EVERY_BYTES:
                return
            checked = size
            # 上傳內容先暫存在系統暫存目錄，再複製到資料目錄。
            for directory in (Path(tempfile.gettempdir()), get_settings().media_dir):
                if not has_free_space(directory, max(0, declared - received)):
                    raise RequestRejected(507, "磁碟空間不足，請先清出空間再試")

        length = headers.get("content-length", "")
        declared = int(length) if length.isascii() and length.isdigit() else 0

        async def guarded_receive():
            nonlocal received
            if checked is None and received == 0:
                check(declared)
            message = await receive()
            if message["type"] == "http.request":
                received += len(message.get("body", b""))
                check(received)
            return message

        await self.app(scope, guarded_receive, send)
