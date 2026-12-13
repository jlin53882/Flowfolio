"""上傳圖片的驗證與存檔（照片庫與作品集共用）。

圖片一律以原始位元組存檔，不重新編碼、不縮小；全程不把整個檔案讀進記憶體。
"""

from __future__ import annotations

import asyncio
import shutil
import uuid
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import date, datetime
from pathlib import Path
from typing import BinaryIO

from fastapi import UploadFile
from fastapi.concurrency import run_in_threadpool
from PIL import ExifTags, Image

from ..core.config import Settings
from ..core.errors import DomainError
from .files import discard_files
from .images import IMAGE_FORMATS, decode_slot
from .storage import ensure_free_space

ALLOWED_TYPES = {"image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp"}
# 有些用戶端（例如 iOS 捷徑）不會替檔案標明格式；這時只看檔案內容判斷。
UNLABELED_TYPES = {None, "", "application/octet-stream"}
# MPO 是部分手機拍的 JPEG（同一檔多張圖），瀏覽器當成 JPEG 顯示。
FORMAT_TO_TYPE = {
    "JPEG": "image/jpeg",
    "MPO": "image/jpeg",
    "PNG": "image/png",
    "WEBP": "image/webp",
}
# 不限邊長；只靠 Pillow 的解壓縮炸彈保護擋掉超過約 1.78 億像素的圖片。
# 正常照片不會碰到這個檔案大小。
MAX_FILE_BYTES = 512 * 1024**2

# 解碼驗證很吃記憶體，一次只做一張；其他上傳在事件迴圈裡等，不占用網站的執行緒。
_inspector = ThreadPoolExecutor(max_workers=1, thread_name_prefix="image-check")


@dataclass(frozen=True)
class StoredImage:
    id: str
    storage_key: str
    path: Path
    original_name: str
    mime_type: str
    size_bytes: int
    taken: date | None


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


def inspect_image(source: BinaryIO | Path) -> tuple[date | None, str]:
    """驗證圖片內容，回傳 EXIF 拍攝日期與實際格式（MIME）；不改動圖片本身。"""
    try:
        with Image.open(source, formats=IMAGE_FORMATS) as image:
            mime = FORMAT_TO_TYPE[image.format or ""]
            size = image.size
        with decode_slot(size):
            # 沒有 EXIF 的 PNG，讀拍攝日期時就會整張解碼，所以也要在名額內。
            with Image.open(source, formats=IMAGE_FORMATS) as image:
                taken = _exif_date(image)
            with Image.open(source, formats=IMAGE_FORMATS) as image:
                if mime == "image/png":
                    image.verify()  # 逐段核對檢查碼，不必解碼
                else:
                    # verify() 看不出 JPEG 沒傳完；用最低解析度解碼整個檔案，少用很多記憶體。
                    image.draft("RGB", (1, 1))
                    image.load()
    except Image.DecompressionBombError as exc:
        raise DomainError("圖片像素數量過大，無法處理", 422, "media_dimensions") from exc
    except Exception as exc:
        raise DomainError("圖片內容無法驗證", 422, "invalid_media") from exc
    return taken, mime


def _save(source: BinaryIO, size: int, destination: Path) -> None:
    ensure_free_space(destination.parent, size)
    destination.parent.mkdir(parents=True, exist_ok=True)
    source.seek(0)
    with destination.open("xb") as target:
        shutil.copyfileobj(source, target, 1024 * 1024)


async def store_images(
    settings: Settings, folder: str, files: list[UploadFile]
) -> list[StoredImage]:
    """驗證並存下整批圖片到 media/<folder>/；任何一張失敗就全部丟棄。"""
    stored: list[StoredImage] = []
    created: list[Path] = []
    try:
        for file in files:
            if file.content_type not in ALLOWED_TYPES and file.content_type not in UNLABELED_TYPES:
                raise DomainError("只接受 JPG、PNG 或 WebP 圖片", 422, "invalid_media_type")
            size = file.size or 0
            if size > MAX_FILE_BYTES:
                raise DomainError("檔案超過 512 MB，不是一般照片的大小", 413, "file_too_large")
            loop = asyncio.get_running_loop()
            taken, mime = await loop.run_in_executor(_inspector, inspect_image, file.file)
            image_id = str(uuid.uuid4())
            storage_key = f"{folder}/{image_id}{ALLOWED_TYPES[mime]}"
            path = settings.media_dir / storage_key
            created.append(path)
            await run_in_threadpool(_save, file.file, size, path)
            name = Path(file.filename or "image").name[:255]
            stored.append(StoredImage(image_id, storage_key, path, name, mime, size, taken))
    except BaseException:
        discard_files(created)
        raise
    return stored
