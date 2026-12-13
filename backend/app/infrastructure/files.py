"""檔案內容比對（照片庫與作品集的重複上傳判斷共用）。"""

from __future__ import annotations

import filecmp
from collections.abc import Iterable
from pathlib import Path


def has_identical_file(new_file: Path, others: Iterable[Path]) -> bool:
    """others 裡是否有和 new_file 逐位元組相同的檔案；呼叫端先用大小篩選。"""
    for other in others:
        try:
            if filecmp.cmp(other, new_file, shallow=False):
                return True
        except FileNotFoundError:
            continue  # 檔案遺失，或比對時剛好被刪除：當作沒有
    return False
