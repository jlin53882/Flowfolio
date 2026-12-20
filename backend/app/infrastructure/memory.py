"""解碼圖片前的記憶體預算：取代固定的像素上限。

不限制邊長或像素；只在「估計要用的記憶體超過目前安全可用量」時才拒絕上傳驗證，
縮圖則改為不解碼、回原圖（安全降級）。估計值只是粗估，所以預算只取可用量的一半。
"""

from __future__ import annotations

import ctypes
import os
from pathlib import Path

from ..core.errors import DomainError

# 取不到可用記憶體時的保守預算。
FALLBACK_BUDGET = 1024**3
# 可用記憶體中最多讓一張圖用掉的比例。
BUDGET_FRACTION = 0.5

# 每像素估計用量（位元組），來自實測：WebP 1.77 億像素約 2.8 GB；HEIC 9500 萬像素約 730 MB。
WEBP_BYTES_PER_PIXEL = 16
WEBP_FILE_FACTOR = 2  # Pillow 會把整份壓縮檔讀進記憶體，解碼器還會再留一份
HEIF_BYTES_PER_PIXEL = 8
PNG_BYTES_PER_PIXEL = 8
JPEG_PROGRESSIVE_BYTES_PER_PIXEL = 6  # 漸進式 JPEG 即使縮小解碼也要整張的係數緩衝區
JPEG_BASELINE_BYTES_PER_PIXEL = 0.1  # 基準 JPEG 以 1/8 解析度解碼


def _windows_available() -> int | None:
    class Status(ctypes.Structure):
        _fields_ = [
            ("length", ctypes.c_ulong),
            ("load", ctypes.c_ulong),
            ("total_phys", ctypes.c_ulonglong),
            ("avail_phys", ctypes.c_ulonglong),
            ("total_page", ctypes.c_ulonglong),
            ("avail_page", ctypes.c_ulonglong),
            ("total_virtual", ctypes.c_ulonglong),
            ("avail_virtual", ctypes.c_ulonglong),
            ("extended", ctypes.c_ulonglong),
        ]

    status = Status()
    status.length = ctypes.sizeof(Status)
    if not ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):  # type: ignore[attr-defined]
        return None
    return int(status.avail_phys)


def _read_int(path: str) -> int | None:
    try:
        with Path(path).open() as handle:
            text = handle.readline().strip()
        return int(text) if text.isdigit() else None
    except OSError:
        return None


def _linux_available() -> int | None:
    available = None
    try:
        with Path("/proc/meminfo").open() as handle:
            for line in handle:
                if line.startswith("MemAvailable:"):
                    available = int(line.split()[1]) * 1024
    except (OSError, ValueError):
        return None
    # 容器內以 cgroup 的剩餘額度為準（取較小者）。
    limit = _read_int("/sys/fs/cgroup/memory.max")
    used = _read_int("/sys/fs/cgroup/memory.current")
    if limit is not None and used is not None and available is not None:
        available = min(available, max(0, limit - used))
    return available


def available_bytes() -> int | None:
    try:
        return _windows_available() if os.name == "nt" else _linux_available()
    except (OSError, AttributeError):
        return None


def budget_bytes() -> int:
    available = available_bytes()
    # 0 是「已經沒有可用記憶體」，不能當成抓不到而給備援預算。
    return FALLBACK_BUDGET if available is None else int(available * BUDGET_FRACTION)


def fits(estimated: float) -> bool:
    return estimated <= budget_bytes()


def ensure_fits(estimated: float) -> None:
    """估計用量超過預算就丟 media_memory；呼叫端已經拿到大型解碼名額。"""
    budget = budget_bytes()
    if estimated > budget:
        need = estimated / 1024**3
        raise DomainError(
            f"圖片太大，目前伺服器記憶體不足以安全處理（約需 {need:.1f} GB，可用 "
            f"{budget / 1024**3:.1f} GB）；原檔未受影響，請釋放記憶體後再試",
            422,
            "media_memory",
        )


def webp_pixels(head: bytes) -> int | None:
    """從 WebP 檔頭讀出宣告的像素數（不開 Pillow，因為它一開檔就整張配置）。"""
    if len(head) < 30 or head[:4] != b"RIFF" or head[8:12] != b"WEBP":
        return None
    kind = head[12:16]
    if kind == b"VP8X":
        width = 1 + int.from_bytes(head[24:27], "little")
        height = 1 + int.from_bytes(head[27:30], "little")
    elif kind == b"VP8 " and head[23:26] == b"\x9d\x01\x2a":
        width = int.from_bytes(head[26:28], "little") & 0x3FFF
        height = int.from_bytes(head[28:30], "little") & 0x3FFF
    elif kind == b"VP8L" and head[20] == 0x2F:
        bits = int.from_bytes(head[21:25], "little")
        width, height = (bits & 0x3FFF) + 1, ((bits >> 14) & 0x3FFF) + 1
    else:
        return None
    return width * height
