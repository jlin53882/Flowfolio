"""HEIC / HEIF（iPhone 照片）的辨識、限制與解碼。

原檔照存；這裡只負責「認得它、擋掉不合格的、解出主圖」，讓驗證與縮圖共用同一套規則。
不用 Pillow 的全域註冊：其他地方的 Image.open(formats=...) 白名單不受影響。
解碼一律要在 decode_slot 內進行（見 images.py）。
"""

from __future__ import annotations

import math
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import BinaryIO

import pillow_heif
from PIL import Image

from ..core.errors import DomainError
from .memory import HEIF_BYTES_PER_PIXEL, ensure_fits

# pillow-heif 的全域選項：只需要主圖，其餘（內嵌縮圖、深度圖、輔助圖）一律不載入。
# libheif 自己的安全限制必須維持開啟（tests 會檢查）。
pillow_heif.options.THUMBNAILS = False
pillow_heif.options.AUX_IMAGES = False
pillow_heif.options.DEPTH_IMAGES = False

# open_heif 會把整份壓縮檔讀進記憶體，所以 HEIC 要有自己的檔案大小上限（手機照片通常 2–10 MB）。
HEIF_MAX_BYTES = 64 * 1024**2
# 連拍等容器會有很多張；只用主圖，但容器本身太複雜就不收。
HEIF_MAX_IMAGES = 32

_FTYP_MAX = 4096
# 主要品牌：HEVC 編碼的 HEIC，或通用 HEIF（mif1/msf1）。
HEIC_BRANDS = {b"heic", b"heix", b"heim", b"heis"}
HEIC_SEQUENCE_BRANDS = {b"hevc", b"hevx", b"hevm", b"hevs"}
HEIF_BRANDS = {b"mif1"}
HEIF_SEQUENCE_BRANDS = {b"msf1"}
# 這些品牌出現在主要或相容品牌裡，就不是這次要支援的照片格式。
REFUSED_BRANDS = {b"avif", b"avis", b"qt  ", b"mp41", b"mp42"}

HEIF_SUFFIXES = {".heic", ".heif", ".hif", ".heics", ".heifs"}
HEIC_MIME = "image/heic"
HEIF_MIME = "image/heif"
HEIC_SEQUENCE_MIME = "image/heic-sequence"
HEIF_SEQUENCE_MIME = "image/heif-sequence"
# 原檔照存；只取主圖。含影像序列的檔案依 IANA 標成 *-sequence。
HEIF_MIMES = (HEIC_MIME, HEIF_MIME, HEIC_SEQUENCE_MIME, HEIF_SEQUENCE_MIME)
# 色彩描述檔太大就不帶進三張縮圖。
ICC_MAX_BYTES = 512 * 1024


def read_head(source: BinaryIO | Path, count: int) -> bytes:
    """讀檔頭並把串流位置歸零。"""
    if isinstance(source, Path):
        with source.open("rb") as handle:
            return handle.read(count)
    source.seek(0)
    head = source.read(count)
    source.seek(0)
    return head


def is_heif_container(head: bytes) -> bool:
    """看起來是 ISO 媒體容器（ftyp）；真正能不能收由 heif_mime 決定。"""
    return head[4:8] == b"ftyp"


def heif_mime(source: BinaryIO | Path) -> str:
    """依 ftyp 判斷 MIME；不是可收的 HEIC／HEIF 就丟錯。只讀有限長度的檔頭。"""
    head = read_head(source, 12)
    if not is_heif_container(head):
        raise ValueError("不是 HEIF 容器")
    length = int.from_bytes(head[:4], "big")
    if not 16 <= length <= _FTYP_MAX or length % 4:
        raise ValueError("ftyp 長度不合理")
    box = read_head(source, length)
    if len(box) != length:
        raise ValueError("ftyp 被截斷")
    major = box[8:12]
    brands = {major, *(box[at : at + 4] for at in range(16, length - 3, 4))}
    if brands & REFUSED_BRANDS:
        raise ValueError("不支援的相容品牌（AVIF 或影片）")
    for names, mime in (
        (HEIC_BRANDS, HEIC_MIME),
        (HEIC_SEQUENCE_BRANDS, HEIC_SEQUENCE_MIME),
        (HEIF_BRANDS, HEIF_MIME),
        (HEIF_SEQUENCE_BRANDS, HEIF_SEQUENCE_MIME),
    ):
        if major in names:
            return mime
    raise ValueError("不支援的 HEIF 品牌")


def file_size(source: BinaryIO | Path) -> int:
    """實際大小（不只信用戶端或框架回報的大小）。"""
    if isinstance(source, Path):
        return source.stat().st_size
    size = source.seek(0, 2)
    source.seek(0)
    return size


def check_file_size(source: BinaryIO | Path) -> None:
    if file_size(source) > HEIF_MAX_BYTES:
        raise DomainError("HEIC 檔案超過 64 MB，不是一般照片的大小", 413, "file_too_large")


def _check_pixels(width: int, height: int) -> None:
    """不設像素上限；只在估計記憶體超過目前的預算時拒絕（見 memory.py）。"""
    if width <= 0 or height <= 0:
        raise DomainError("圖片尺寸不合理", 422, "invalid_media")
    ensure_fits(width * height * HEIF_BYTES_PER_PIXEL)


@contextmanager
def open_primary(source: BinaryIO | Path) -> Iterator[Image.Image]:
    """完整解碼主圖並交出 PIL 圖片；呼叫端要在 decode_slot 內使用，離開前不要保留圖片。

    不用 verify()／draft()：pillow-heif 的 verify 是空的，draft 會改用內嵌縮圖，兩者都驗不到主圖。
    """
    check_file_size(source)
    heif_mime(source)  # 每個入口（上傳驗證、縮圖、匯入）都先過品牌檢查
    ensure_fits(file_size(source))  # open_heif 會整檔讀進記憶體，先確認放得下
    handle = source.open("rb") if isinstance(source, Path) else source
    container = primary = image = None
    try:
        handle.seek(0)
        container = pillow_heif.open_heif(handle, convert_hdr_to_8bit=True)
        if not 1 <= len(container) <= HEIF_MAX_IMAGES:
            raise DomainError("HEIC 容器內的圖片數量不合理", 422, "media_complexity")
        primary = container[container.primary_index]
        declared = primary.size
        _check_pixels(*declared)  # 解碼前先看宣告的尺寸
        primary.load()
        # 像素數不同才重算（寬高對調不算）；不能把自己的配置再算一次。
        if math.prod(primary.size) != math.prod(declared):
            _check_pixels(*primary.size)
        image = primary.to_pillow()
        yield image
    finally:
        if image is not None:
            image.close()
        # 例外的 traceback 會抓住這個函式的區域變數；先放掉，解碼出的圖片才不會多活。
        container = primary = image = None
        if isinstance(source, Path):
            handle.close()
