from __future__ import annotations

import argparse
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))


def main() -> int:
    parser = argparse.ArgumentParser(description="Flowfolio SQLite 與媒體一致性備份工具")
    parser.add_argument("--data-dir", type=Path, help="覆寫 FLOWFOLIO_DATA_DIR")
    args = parser.parse_args()
    if args.data_dir:
        os.environ["FLOWFOLIO_DATA_DIR"] = str(args.data_dir)
    from app.core.config import get_settings
    from app.core.errors import DomainError
    from app.infrastructure.backup import create_backup

    get_settings.cache_clear()
    try:
        result = create_backup(get_settings())
    except DomainError as exc:
        print(f"備份失敗：{exc.message}", file=sys.stderr)
        return 1
    print(f"備份完成：{get_settings().backup_dir / result['archive_name']}")
    print(f"檔案數：{result['file_count']}，資料庫 SHA-256：{result['database_sha256']}")
    # 備份檔已經建立，但內容或另存不完整：回傳失敗，讓排程看得出來。
    if result["missing_files"]:
        print(
            f"注意：{len(result['missing_files'])} 張照片的原檔不見了，備份裡沒有：",
            file=sys.stderr,
        )
        for key in result["missing_files"]:
            print(f"  {key}", file=sys.stderr)
    if result["copy_error"]:
        print(f"注意：備份沒有另存成功：{result['copy_error']}", file=sys.stderr)
    return 2 if result["missing_files"] or result["copy_error"] else 0


if __name__ == "__main__":
    raise SystemExit(main())
