from __future__ import annotations

import sqlite3
from contextlib import closing
from pathlib import Path

import pytest
from alembic import command
from alembic.config import Config
from app.core.config import get_settings


def test_duplicate_media_positions_are_backfilled_in_insert_order(tmp_path, monkeypatch):
    monkeypatch.setenv("FLOWFOLIO_DATA_DIR", str(tmp_path))
    get_settings.cache_clear()
    root = Path(__file__).resolve().parents[2]
    config = Config(str(root / "alembic.ini"))
    config.set_main_option("script_location", str(root / "backend" / "alembic"))
    database = get_settings().database_path
    config.set_main_option("sqlalchemy.url", get_settings().database_url)
    command.upgrade(config, "0003_work_record_month_day")

    insert_media = (
        "INSERT INTO portfolio_media (id, portfolio_item_id, storage_key, original_name, "
        "mime_type, size_bytes, position, missing) VALUES (?, ?, ?, ?, 'image/png', 1, ?, 0)"
    )
    with closing(sqlite3.connect(database)) as db, db:
        for item in ("duplicated", "ordered"):
            db.execute(
                "INSERT INTO portfolio_items (id, date, project, category, content, "
                "created_at, updated_at) VALUES (?, '2026-11-01', 'p', 'c', '', "
                "'2026-11-01', '2026-11-01')",
                (item,),
            )
        for media, item, position in (
            ("z", "duplicated", 0),
            ("a", "duplicated", 0),
            ("m", "duplicated", 0),
            ("x", "ordered", 5),
            ("y", "ordered", 2),
        ):
            db.execute(insert_media, (media, item, media, media, position))

    command.upgrade(config, "head")

    with closing(sqlite3.connect(database)) as db:
        rows = dict(db.execute("SELECT id, position FROM portfolio_media").fetchall())
    get_settings.cache_clear()
    assert rows == {"z": 0, "a": 1, "m": 2, "x": 5, "y": 2}


def test_photo_gallery_tables_are_added_and_cascade(tmp_path, monkeypatch):
    monkeypatch.setenv("FLOWFOLIO_DATA_DIR", str(tmp_path))
    get_settings.cache_clear()
    root = Path(__file__).resolve().parents[2]
    config = Config(str(root / "alembic.ini"))
    config.set_main_option("script_location", str(root / "backend" / "alembic"))
    config.set_main_option("sqlalchemy.url", get_settings().database_url)
    database = get_settings().database_path
    command.upgrade(config, "0004_portfolio_media_position")
    with closing(sqlite3.connect(database)) as db:
        tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master")}
    assert "photo_albums" not in tables

    command.upgrade(config, "head")
    with closing(sqlite3.connect(database)) as db, db:
        db.execute("PRAGMA foreign_keys = ON")
        db.execute(
            "INSERT INTO photo_albums (id, name, created_at, updated_at) "
            "VALUES ('a', '日常', '2026-11-01', '2026-11-01')"
        )
        db.execute(
            "INSERT INTO photos (id, album_id, storage_key, original_name, mime_type, "
            "size_bytes, taken_date, created_at) "
            "VALUES ('p', 'a', 'gallery/a/p.png', 'p.png', 'image/png', 1, '2026-11-01', "
            "'2026-11-01')"
        )
        db.execute("DELETE FROM photo_albums WHERE id = 'a'")
        remaining = db.execute("SELECT COUNT(*) FROM photos").fetchone()[0]
    get_settings.cache_clear()
    assert remaining == 0


def test_video_columns_keep_photos_and_refuse_downgrade_with_videos(tmp_path, monkeypatch):
    monkeypatch.setenv("FLOWFOLIO_DATA_DIR", str(tmp_path))
    get_settings.cache_clear()
    root = Path(__file__).resolve().parents[2]
    config = Config(str(root / "alembic.ini"))
    config.set_main_option("script_location", str(root / "backend" / "alembic"))
    config.set_main_option("sqlalchemy.url", get_settings().database_url)
    database = get_settings().database_path
    command.upgrade(config, "0005_photo_gallery")
    with closing(sqlite3.connect(database)) as db, db:
        db.execute(
            "INSERT INTO photo_albums (id, name, created_at, updated_at) "
            "VALUES ('a', '日常', '2026-11-01', '2026-11-01')"
        )
        db.execute(
            "INSERT INTO photos (id, album_id, storage_key, original_name, mime_type, "
            "size_bytes, taken_date, created_at) "
            "VALUES ('p', 'a', 'gallery/a/p.png', 'p.png', 'image/png', 1, '2026-11-01', "
            "'2026-11-01')"
        )

    command.upgrade(config, "head")
    with closing(sqlite3.connect(database)) as db, db:
        assert db.execute("SELECT kind, poster_key FROM photos").fetchone() == ("photo", None)
        db.execute("UPDATE photos SET kind = 'video'")
    with pytest.raises(RuntimeError, match="支影片"):
        command.downgrade(config, "0005_photo_gallery")

    with closing(sqlite3.connect(database)) as db, db:
        db.execute("UPDATE photos SET kind = 'photo'")
    command.downgrade(config, "0005_photo_gallery")
    with closing(sqlite3.connect(database)) as db:
        columns = {row[1] for row in db.execute("PRAGMA table_info(photos)")}
        count = db.execute("SELECT COUNT(*) FROM photos").fetchone()[0]
    get_settings.cache_clear()
    assert count == 1 and "kind" not in columns and "storage_key" in columns
