"""作品圖片的縮圖衍生檔。

原圖保持不動；縮圖是可隨時重建的快取，放在 data/thumbnails（不進備份）。
"""

from __future__ import annotations

import logging
import os
import threading
import uuid
from collections.abc import Iterable, Iterator
from concurrent.futures import CancelledError, Future, ThreadPoolExecutor
from contextlib import contextmanager
from pathlib import Path
from typing import BinaryIO

from PIL import Image, ImageOps

from ..core.config import Settings

logger = logging.getLogger(__name__)

# 只用這幾種解碼器開圖；手機的 MPO 由 JPEG 解碼器開啟。
IMAGE_FORMATS = ("JPEG", "PNG", "WEBP")

# 各用途的長邊上限（px）：相簿縮圖列、作品牆卡片、相簿大圖。
VARIANT_SIZES = {"view": 1600, "card": 800, "thumb": 160}

# 一張大圖解碼要用幾百 MB，所以全站一次只產一張，其餘排隊；同一張只排一次。
_worker = ThreadPoolExecutor(max_workers=1, thread_name_prefix="thumbnails")
_queued: dict[str, Future[bool]] = {}
_queue_lock = threading.Lock()


# 邊長不限之後，超大圖解碼一張可能用到幾 GB（實測 1.77 億像素的 WebP 約 2.8 GB）。
# 驗證和縮圖各有一條執行緒，超過這個像素數的圖兩邊合起來一次只解一張；一般照片不受影響。
LARGE_PIXELS = 64_000_000
_large_decode = threading.Lock()


def _needs_slot(source: BinaryIO | Path) -> bool:
    """只讀檔頭判斷。WebP 一開檔就配置整張的緩衝區，所以一律算大圖。"""
    try:
        if isinstance(source, Path):
            with source.open("rb") as handle:
                head = handle.read(12)
        else:
            source.seek(0)
            head = source.read(12)
            source.seek(0)
        if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
            return True
        with Image.open(source, formats=("JPEG", "PNG")) as image:
            return image.width * image.height > LARGE_PIXELS
    except Exception:  # noqa: BLE001
        return False  # 開不起來的檔案不會解碼，由呼叫端回報


@contextmanager
def decode_slot(source: BinaryIO | Path) -> Iterator[None]:
    """呼叫端要在裡面才開圖，並在離開前放掉解碼出的物件。"""
    if not _needs_slot(source):
        yield
        return
    with _large_decode:
        yield


def variant_path(settings: Settings, media_id: str, variant: str) -> Path:
    return settings.thumbnail_dir / f"{media_id}_{variant}.webp"


def has_variants(settings: Settings, media_id: str) -> bool:
    return all(variant_path(settings, media_id, name).is_file() for name in VARIANT_SIZES)


def request_variants(settings: Settings, media_id: str, source: Path) -> Future[bool]:
    """排隊產生縮圖；結果為 False 代表原圖無法讀取，由呼叫端改用原圖。"""
    with _queue_lock:
        future = _queued.get(media_id)
        if future is None:
            future = _worker.submit(_make_variants, settings, media_id, source)
            _queued[media_id] = future
        else:
            return future
    # 已經做完時會立刻呼叫，所以不能在持有鎖的時候登記。
    future.add_done_callback(lambda _: _queued.pop(media_id, None))
    return future


def cancel_queued_variants() -> None:
    """服務停止時放棄還沒開始的縮圖；下次啟動會補產。"""
    with _queue_lock:
        waiting = list(_queued.values())
    for future in waiting:
        future.cancel()


def _render(source: Path, targets: dict[str, Path]) -> None:
    # 獨立成函式：回傳時解碼出的圖片就釋放，仍在名額內。
    with Image.open(source, formats=IMAGE_FORMATS) as original:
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


def _make_variants(settings: Settings, media_id: str, source: Path) -> bool:
    if has_variants(settings, media_id):
        return True
    targets = {name: variant_path(settings, media_id, name) for name in VARIANT_SIZES}
    try:
        settings.thumbnail_dir.mkdir(parents=True, exist_ok=True)
        with decode_slot(source):
            _render(source, targets)
    except Exception:
        logger.warning("無法產生縮圖：%s", media_id, exc_info=True)
        return False
    if not source.is_file():  # 產生途中照片被刪除，不留下沒有主人的縮圖
        remove_variants(settings, media_id)
        return False
    return True


def remove_variants(settings: Settings, media_id: str) -> bool:
    """刪除縮圖；有任何一張刪不掉就回傳 False。"""
    removed = True
    for name in VARIANT_SIZES:
        try:
            variant_path(settings, media_id, name).unlink(missing_ok=True)
        except OSError:
            removed = False
            logger.warning("縮圖暫時無法刪除：%s", media_id)
    return removed


def backfill_variants(
    settings: Settings, media: Iterable[tuple[str, str]], stop: threading.Event
) -> None:
    """為既有圖片補產縮圖；media 為 (media_id, storage_key)。一次排一張，讓新的需求插隊。"""
    for media_id, storage_key in media:
        if stop.is_set():
            return
        source = settings.media_dir / storage_key
        if source.is_file() and not has_variants(settings, media_id):
            try:
                request_variants(settings, media_id, source).result()
            except CancelledError:
                return
