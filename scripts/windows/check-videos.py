"""核對影片備份：資料庫裡的每支影片，原檔和備份都要在、大小要對。缺少的逐行列出，結束碼 3。"""

import sqlite3
import sys
from contextlib import closing
from pathlib import Path


def main(data_dir: Path, target: Path) -> int:
    uri = f"{(data_dir / 'flowfolio.db').resolve().as_uri()}?mode=ro"
    with closing(sqlite3.connect(uri, uri=True, timeout=10)) as db:
        columns = {row[1] for row in db.execute("PRAGMA table_info(photos)")}
        if "kind" not in columns:
            return 0  # 還沒有影片功能的舊資料庫
        query = "SELECT storage_key, size_bytes FROM photos WHERE kind = 'video' ORDER BY id"
        videos = db.execute(query).fetchall()
    missing = 0
    for key, size in videos:
        for path in (data_dir / "media" / key, target / key.removeprefix("gallery/")):
            if not path.is_file() or path.stat().st_size != size:
                print(path)
                missing += 1
    return 3 if missing else 0


if __name__ == "__main__":
    raise SystemExit(main(Path(sys.argv[1]), Path(sys.argv[2])))
