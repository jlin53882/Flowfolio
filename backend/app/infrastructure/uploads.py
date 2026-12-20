"""上傳圖片的驗證與存檔（照片庫與作品集共用）。

圖片一律以原始位元組存檔，不重新編碼、不縮小；全程不把整個檔案讀進記憶體。
"""

from __future__ import annotations

import asyncio
import logging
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
from .heif import (
    file_size,
    heif_mime,
    is_heif_container,
    open_primary,
    read_head,
)
from .images import IMAGE_FORMATS, decode_estimate, decode_slot, ensure_webp_fits
from .memory import ensure_fits, fits
from .storage import ensure_free_space

# 實際格式（由內容判斷）對應的存檔副檔名；HEIC／HEIF 原檔照存，不轉檔。
logger = logging.getLogger(__name__)

ALLOWED_TYPES = {
    "image/jpeg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
    "image/heic": ".heic",
    "image/heif": ".heif",
    "image/heic-sequence": ".heics",
    "image/heif-sequence": ".heifs",
}
# 所有可能出現的圖片副檔名（含舊資料匯入的 .jpeg）：備份與匯入都由這裡衍生，不各自維護一份。
# .hif 只是 HEIF 的簡寫副檔名，不會用來存檔。
IMAGE_SUFFIXES = {*ALLOWED_TYPES.values(), ".jpeg", ".hif"}
# Pillow／pillow-heif 回報「檔案沒傳完或被截斷」時的關鍵字（小寫比對）。
INCOMPLETE_WORDS = ("truncated", "broken data stream", "unexpected end of file", "被截斷")
# 用戶端宣告的類型只用來初篩；真正的格式一律以內容為準。
DECLARED_TYPES = set(ALLOWED_TYPES)
# 有些用戶端（例如 iOS 捷徑）不會替檔案標明格式；這時只看檔案內容判斷。
UNLABELED_TYPES = {None, "", "application/octet-stream"}
# MPO 是部分手機拍的 JPEG（同一檔多張圖），瀏覽器當成 JPEG 顯示。
FORMAT_TO_TYPE = {
    "JPEG": "image/jpeg",
    "MPO": "image/jpeg",
    "PNG": "image/png",
    "WEBP": "image/webp",
}
# 不限邊長與像素；解碼前依估計記憶體與可用量比較（memory.py），不足時才拒絕。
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
        return _date_from_exif(image.getexif())
    except (OSError, AttributeError):
        return None


def _png_exif_date(source: BinaryIO | Path) -> date | None:
    """記憶體不夠整張解碼時，逐段掃 PNG 只取 eXIf 區塊（可能在影像資料之後）。"""
    handle = source.open("rb") if isinstance(source, Path) else source
    try:
        handle.seek(8)
        while header := handle.read(8):
            if len(header) < 8:
                return None
            length, kind = int.from_bytes(header[:4], "big"), header[4:]
            if kind == b"eXIf":
                if length > 1024 * 1024:
                    return None
                exif = Image.Exif()
                exif.load(handle.read(length))
                return _date_from_exif(exif)
            if kind == b"IEND":
                return None
            handle.seek(length + 4, 1)
    except (OSError, ValueError, SyntaxError, KeyError):
        return None
    finally:
        if isinstance(source, Path):
            handle.close()
        else:
            source.seek(0)
    return None


def _date_from_exif(exif: Image.Exif) -> date | None:
    try:
        raw = exif.get_ifd(ExifTags.IFD.Exif).get(ExifTags.Base.DateTimeOriginal)
        raw = raw or exif.get(ExifTags.Base.DateTime)
        if not raw:
            return None
        return datetime.strptime(str(raw).strip()[:19], "%Y:%m:%d %H:%M:%S").date()
    except (ValueError, OSError, KeyError, AttributeError):
        return None


def _verify_heif(source: BinaryIO | Path) -> tuple[date | None, str]:
    mime = heif_mime(source)
    # 完整解碼主圖才算驗證過；離開前就釋放解碼出的圖片。
    with open_primary(source) as image:
        return _exif_date(image), mime


def _verify(source: BinaryIO | Path) -> tuple[date | None, str]:
    if is_heif_container(read_head(source, 12)):
        return _verify_heif(source)
    ensure_webp_fits(source)
    # 獨立成函式：回傳時解碼出的圖片就釋放，仍在解碼名額內。
    with Image.open(source, formats=IMAGE_FORMATS) as image:
        mime = FORMAT_TO_TYPE[image.format or ""]
        estimate = decode_estimate(image)
        if mime != "image/png":  # PNG 只逐段核對，驗證本身不解碼
            ensure_fits(estimate)
        else:  # verify() 會把單一區塊整段讀進記憶體，區塊最大就是整個檔案
            ensure_fits(file_size(source))
        # 沒有 EXIF 的 PNG 讀拍攝日期時會整張解碼；記憶體不夠時寧可不讀日期。
        # PNG 已經帶有 EXIF 時不必解碼就讀得到。
        can_read = mime != "image/png" or "exif" in image.info or fits(estimate)
        taken = _exif_date(image) if can_read else _png_exif_date(source)
        if mime == "image/webp":
            image.load()  # WebP 開檔就整份讀進記憶體；同一次開檔完成驗證，不要再開第二次
            return taken, mime
    with Image.open(source, formats=IMAGE_FORMATS) as image:
        if mime == "image/png":
            image.verify()  # 逐段核對檢查碼，不必解碼
        else:
            # verify() 看不出 JPEG 沒傳完；用最低解析度解碼整個檔案，少用很多記憶體。
            image.draft("RGB", (1, 1))
            image.load()
    return taken, mime


def _log_rejected(source: BinaryIO | Path, error: Exception) -> None:
    """驗證失敗時留下例外類型與檔頭前 16 位元組（十六進位），事後才查得出是什麼檔案。"""
    try:
        head = read_head(source, 16).hex(" ")
    except OSError:
        head = "（讀不到）"
    # 第三方例外文字可能含換行或很長，壓成單行再寫。
    reason = "".join(ch if ch.isprintable() else " " for ch in str(error))
    reason = " ".join(reason.split())[:200]
    code = getattr(error, "code", "")
    logger.warning("圖片驗證失敗：%s %s：%s；檔頭 %s", type(error).__name__, code, reason, head)


def inspect_image(source: BinaryIO | Path) -> tuple[date | None, str]:
    """驗證圖片內容，回傳 EXIF 拍攝日期與實際格式（MIME）；不改動圖片本身。"""
    try:
        with decode_slot(source):
            taken, mime = _verify(source)
    except DomainError as exc:
        _log_rejected(source, exc)
        raise  # 檔案太大、記憶體不足等明確的原因不要被改寫成「內容無法驗證」
    except MemoryError as exc:
        _log_rejected(source, exc)
        raise DomainError(
            "圖片太大，伺服器記憶體不足以處理；原檔未受影響，請稍後再試", 422, "media_memory"
        ) from exc
    except Image.UnidentifiedImageError as exc:
        _log_rejected(source, exc)
        raise DomainError(
            "無法辨識這個檔案的圖片格式（支援 JPG、PNG、WebP、HEIC）", 422, "invalid_media"
        ) from exc
    except Exception as exc:
        _log_rejected(source, exc)
        # 手機傳到一半中斷或檔案損壞時，Pillow 會回報被截斷或資料中斷。
        if any(word in str(exc).casefold() for word in INCOMPLETE_WORDS):
            raise DomainError(
                "圖片檔案不完整（可能沒有傳完或已損壞），請重新傳送", 422, "invalid_media"
            ) from exc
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
            declared = (file.content_type or "").split(";")[0].strip().lower()
            if declared not in DECLARED_TYPES and declared not in UNLABELED_TYPES:
                raise DomainError(
                    "只接受 JPG、PNG、WebP 或 HEIC 圖片", 422, "invalid_media_type"
                )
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
