"""作品圖片的縮圖衍生檔。

原圖保持不動；縮圖是可隨時重建的快取，放在 data/thumbnails（不進備份）。
"""

from __future__ import annotations

import io
import logging
import os
import threading
import uuid
from collections import defaultdict
from collections.abc import Iterable
from pathlib import Path

from PIL import Image, ImageOps

from ..core.config import Settings
from ..core.errors import DomainError

logger = logging.getLogger(__name__)

# 各用途的長邊上限（px）：相簿縮圖列、作品牆卡片、相簿大圖。
VARIANT_SIZES = {"view": 1600, "card": 800, "thumb": 160}

_locks: defaultdict[str, threading.Lock] = defaultdict(threading.Lock)
# 邊長不限之後，一張大圖解碼可能要上 GB 記憶體：同時最多解兩張。
DECODE_LIMIT = 2
_decoding = threading.BoundedSemaphore(DECODE_LIMIT)


def verify_image(data: bytes) -> None:
    """確認內容是完整可辨識的圖片。不限邊長，只保留 Pillow 的解壓縮炸彈保護。"""
    try:
        with Image.open(io.BytesIO(data)) as image:
            image.verify()
    except Image.DecompressionBombError as exc:
        raise DomainError("圖片像素數量過大，無法處理", 422, "media_dimensions") from exc
    except Exception as exc:
        raise DomainError("圖片內容無法驗證", 422, "invalid_media") from exc


def variant_path(settings: Settings, media_id: str, variant: str) -> Path:
    return settings.thumbnail_dir / f"{media_id}_{variant}.webp"


def ensure_variants(settings: Settings, media_id: str, source: Path) -> bool:
    """產生缺少的縮圖；原圖無法讀取時回傳 False，由呼叫端改用原圖。"""
    targets = {name: variant_path(settings, media_id, name) for name in VARIANT_SIZES}
    with _locks[media_id]:
        if all(path.is_file() for path in targets.values()):
            return True
        try:
            settings.thumbnail_dir.mkdir(parents=True, exist_ok=True)
            with _decoding, Image.open(source) as original:
                largest = max(VARIANT_SIZES.values())
                # JPEG 可直接以較低解析度解碼，大幅縮短大圖的處理時間。
                original.draft("RGB", (largest, largest))
                image = ImageOps.exif_transpose(original)
                if image.mode not in ("RGB", "RGBA"):
                    image = image.convert("RGBA" if image.has_transparency_data else "RGB")
                # 由大到小依序縮放，每一級沿用上一級結果。
                for name, size in sorted(VARIANT_SIZES.items(), key=lambda row: -row[1]):
                    image.thumbnail((size, size))
                    temporary = targets[name].with_name(f".{uuid.uuid4().hex}.tmp")
                    try:
                        image.save(temporary, "WEBP", quality=80, method=2)
                        os.replace(temporary, targets[name])
                    finally:
                        temporary.unlink(missing_ok=True)
        except Exception:
            logger.warning("無法產生縮圖：%s", media_id, exc_info=True)
            return False
    return True


def remove_variants(settings: Settings, media_id: str) -> None:
    for name in VARIANT_SIZES:
        try:
            variant_path(settings, media_id, name).unlink(missing_ok=True)
        except OSError:
            logger.warning("無法刪除縮圖：%s", media_id, exc_info=True)


def backfill_variants(
    settings: Settings, media: Iterable[tuple[str, str]], stop: threading.Event
) -> None:
    """為既有圖片補產縮圖；media 為 (media_id, storage_key)。"""
    for media_id, storage_key in media:
        if stop.is_set():
            return
        source = settings.media_dir / storage_key
        if source.is_file():
            ensure_variants(settings, media_id, source)
