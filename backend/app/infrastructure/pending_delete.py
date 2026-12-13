"""刪不掉的檔案記下來稍後重試。

Windows 上檔案還有人在下載或播放時不能刪除。紀錄放在資料目錄的 pending-delete/，
服務中途停掉，下次啟動時接著清。
"""

from __future__ import annotations

import hashlib
import logging
import threading
from pathlib import Path

from ..core.config import Settings

logger = logging.getLogger(__name__)

RETRY_SECONDS = 30
_lock = threading.Lock()
_timer: threading.Timer | None = None


def _folder(settings: Settings) -> Path:
    return settings.resolved_data_dir / "pending-delete"


def defer(settings: Settings, key: str) -> None:
    """記下 media 底下刪不掉的檔案。"""
    folder = _folder(settings)
    folder.mkdir(parents=True, exist_ok=True)
    (folder / hashlib.sha256(key.encode()).hexdigest()).write_text(key, encoding="utf-8")
    _schedule(settings)


def retry(settings: Settings) -> None:
    """刪除之前刪不掉的檔案；還有剩就排下一次。"""
    global _timer
    with _lock:
        _timer = None
    root = settings.media_dir.resolve()
    remaining = False
    for marker in _folder(settings).glob("*"):
        try:
            path = (root / marker.read_text(encoding="utf-8")).resolve()
            if path.is_relative_to(root):
                path.unlink(missing_ok=True)
            marker.unlink(missing_ok=True)
        except (OSError, ValueError):
            remaining = True
    if remaining:
        _schedule(settings)


def _schedule(settings: Settings) -> None:
    global _timer
    with _lock:
        if _timer is None:
            _timer = threading.Timer(RETRY_SECONDS, retry, [settings])
            _timer.daemon = True
            _timer.start()
