"""資料安全：刪除與備份互斥、上傳資源限制、異常輸入、匯入與匯出的完整性。"""

from __future__ import annotations

import asyncio
import io
import json
import sqlite3
import subprocess
import sys
import threading
import zipfile
from concurrent.futures import Future, ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace

import pytest
from app.api import image_response
from app.core.config import get_settings
from app.core.errors import DomainError
from app.db.session import get_engine
from app.infrastructure import backup as backup_module
from app.infrastructure import images, storage, uploads
from app.infrastructure.backup import create_backup
from app.infrastructure.exports import csv_safe
from app.infrastructure.files import media_lock, purge_marked_files
from app.infrastructure.legacy_import import run_legacy_import
from PIL import Image
from sqlalchemy.orm import Session
from test_gallery import make_album, png, remove_album, upload

SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"


def encode(image: Image.Image, image_format: str, **options) -> bytes:
    stream = io.BytesIO()
    image.save(stream, format=image_format, **options)
    return stream.getvalue()


def media_files() -> list[Path]:
    return [path for path in get_settings().media_dir.rglob("*") if path.is_file()]


def purge() -> None:
    with Session(get_engine()) as db:
        purge_marked_files(db, get_settings())


# ───────────── 輸入驗證 ─────────────


def test_huge_income_is_rejected(client):
    """一筆超大金額曾讓加總溢位，工作清單與分析頁都打不開。"""
    body = {"month": "2026-12", "name": "工作", "type": "工作"}
    created = client.post("/api/v1/works", json={**body, "income": "1000000000"})
    assert created.status_code == 201
    for income in ("1000000001", str(2**63 - 1)):
        assert client.post("/api/v1/works", json={**body, "income": income}).status_code == 422
        path = f"/api/v1/works/{created.json()['id']}"
        assert client.patch(path, json={"income": income}).status_code == 422
    assert client.get("/api/v1/works?limit=10").status_code == 200
    assert client.get("/api/v1/analytics/summary").status_code == 200


def test_invalid_patches_do_not_crash(client):
    work = client.post("/api/v1/works", json={"name": "甲", "month": "2026-12"}).json()
    todo = client.post("/api/v1/todos", json={"title": "乙", "date": "2026-12-01"}).json()
    item = client.post("/api/v1/portfolio", json={"project": "丙", "date": "2026-12-01"}).json()
    # 不可空白的欄位給 null 等於沒有要改，和其他欄位的規則一致。
    same = client.patch(f"/api/v1/works/{work['id']}", json={"name": None, "type": None})
    assert (same.status_code, same.json()["name"]) == (200, "甲")
    for path in (f"/api/v1/todos/{todo['id']}", f"/api/v1/portfolio/{item['id']}"):
        kept = client.patch(path, json={"date": None})
        assert (kept.status_code, kept.json()["date"]) == (200, "2026-12-01")
        for time in ("001:2", "99:99", "abc", "²:00"):
            assert client.patch(path, json={"time": time}).status_code == 422
        assert client.patch(path, json={"time": "08:30"}).json()["time"] == "08:30"
        assert client.patch(path, json={"time": None}).json()["time"] is None
    assert (
        client.post("/api/v1/portfolio", json={"project": "x", "time": "25:00"}).status_code == 422
    )
    assert client.post("/api/v1/works", json={"name": "x", "quote_id": "no"}).status_code == 422
    assert client.patch(f"/api/v1/works/{work['id']}", json={"quote_id": "no"}).status_code == 422
    assert (
        client.post("/api/v1/goals", json={"title": "x", "target_value": "1e-9"}).status_code == 422
    )
    assert client.get(f"/api/v1/works?limit=1&offset={2**70}").status_code == 422


def test_json_body_size_is_limited(client):
    response = client.post("/api/v1/todos", json={"title": "x" * (3 * 1024**2)})
    assert response.status_code == 413
    assert response.json()["error"]["code"] == "request_too_large"

    def chunks():  # 沒有 Content-Length 時也要邊收邊擋
        for _ in range(3):
            yield b" " * 1024**2

    streamed = client.post(
        "/api/v1/todos", content=chunks(), headers={"content-type": "application/json"}
    )
    assert streamed.status_code == 413


# ───────────── 上傳 ─────────────


def test_only_real_jpg_png_webp_are_stored(client):
    album = make_album(client)
    image = Image.new("RGB", (16, 16), "#0f766e")
    for image_format in ("GIF", "BMP", "TIFF"):
        fake = upload(client, album["id"], ("a.jpg", encode(image, image_format), "image/jpeg"))
        assert fake.status_code == 422
    # 標錯格式但確實是可接受的圖片：依實際內容存。
    mislabeled = upload(client, album["id"], ("a.jpg", encode(image, "PNG"), "image/jpeg"))
    assert mislabeled.json()["added"][0]["mime_type"] == "image/png"
    webp = upload(client, album["id"], ("a.webp", encode(image, "WEBP"), "image/webp"))
    assert webp.json()["added"][0]["mime_type"] == "image/webp"
    # 部分手機的 JPEG 一個檔案含多張圖（MPO）。
    second = Image.new("RGB", (16, 16), "#aa5500")
    mpo = encode(image, "MPO", save_all=True, append_images=[second])
    phone = upload(client, album["id"], ("phone.jpg", mpo, "image/jpeg")).json()["added"][0]
    assert phone["mime_type"] == "image/jpeg"
    assert client.get(phone["url"]).content == mpo
    assert client.get(phone["thumb_url"]).headers["content-type"] == "image/webp"


@pytest.mark.parametrize("image_format", ["JPEG", "PNG", "WEBP"])
def test_truncated_image_is_rejected(client, image_format):
    album = make_album(client)
    data = encode(Image.effect_noise((600, 400), 80).convert("RGB"), image_format)
    mime = f"image/{image_format.lower()}"
    cut = upload(client, album["id"], ("cut", data[: len(data) // 2], mime))
    assert cut.status_code == 422
    assert upload(client, album["id"], ("ok", data, mime)).status_code == 201


def test_parallel_uploads_share_the_free_space(monkeypatch, tmp_path):
    """兩個上傳各自都放得下、合起來放不下：後到的要在收檔案之前就拒絕。"""
    # 資料目錄放在暫存目錄旁，兩者一定在同一顆磁碟（CI 的工作目錄和暫存目錄不同磁碟）。
    monkeypatch.setenv("FLOWFOLIO_DATA_DIR", str(tmp_path / "data"))
    get_settings.cache_clear()
    free = storage.MIN_FREE_BYTES + 250
    monkeypatch.setattr(storage.shutil, "disk_usage", lambda _: SimpleNamespace(free=free))
    headers = [(b"content-type", b"multipart/form-data"), (b"content-length", b"100")]
    scope = {"type": "http", "headers": headers}

    async def receive():
        return {"type": "http.request", "body": b"x" * 100}

    async def scenario():
        arrived, release = asyncio.Event(), asyncio.Event()

        async def slow_app(_, guarded, __):
            await guarded()
            arrived.set()
            await release.wait()

        async def fast_app(_, guarded, __):
            await guarded()

        first = asyncio.create_task(storage.RequestGuard(slow_app)(scope, receive, None))
        await arrived.wait()
        with pytest.raises(storage.RequestRejected) as error:
            await storage.RequestGuard(fast_app)(scope, receive, None)
        assert error.value.status_code == 507
        release.set()
        await first
        await storage.RequestGuard(fast_app)(scope, receive, None)

    asyncio.run(scenario())


def test_temporary_and_media_on_different_disks_are_counted_separately(monkeypatch, tmp_path):
    temporary, media = tmp_path / "c", tmp_path / "d"
    temporary.mkdir()
    media.mkdir()
    real_stat = Path.stat
    monkeypatch.setattr(storage.tempfile, "gettempdir", lambda: str(temporary))
    monkeypatch.setattr(storage, "get_settings", lambda: SimpleNamespace(media_dir=media))
    free = SimpleNamespace(free=storage.MIN_FREE_BYTES + 300)
    monkeypatch.setattr(storage.shutil, "disk_usage", lambda _: free)
    monkeypatch.setitem(storage._reserved, "test", (200, 200))
    assert not storage._uploads_fit()
    monkeypatch.setattr(
        Path,
        "stat",
        lambda path, **options: SimpleNamespace(st_dev=path.name)
        if path in (temporary, media)
        else real_stat(path, **options),
    )
    monkeypatch.setattr(storage, "_existing", lambda path: path)
    assert storage._uploads_fit()


def test_photo_deleted_while_waiting_for_its_thumbnail(client, monkeypatch):
    album = make_album(client)
    photo = upload(client, album["id"], ("a.png", png(), "image/png")).json()["added"][0]
    client.get(photo["thumb_url"])

    def deleted(*_):
        media_files()[0].unlink()
        future = Future()
        future.set_result(False)
        return future

    monkeypatch.setattr(image_response, "has_variants", lambda *_: False)
    monkeypatch.setattr(image_response, "request_variants", deleted)
    assert client.get(photo["thumb_url"]).status_code == 404


def test_full_disk_is_reported_and_leaves_nothing(client, monkeypatch):
    album = make_album(client)
    monkeypatch.setattr(storage.shutil, "disk_usage", lambda _: SimpleNamespace(free=1024**3))
    response = upload(client, album["id"], ("a.png", png(), "image/png"))
    assert response.status_code == 507
    assert response.json()["error"]["code"] == "storage_full"
    assert client.post("/api/v1/maintenance/backup").status_code == 507
    assert media_files() == []
    assert not list(get_settings().backup_dir.glob("*"))
    # 一般紀錄照常可用。
    assert client.post("/api/v1/todos", json={"title": "還能記"}).status_code == 201


def test_half_written_upload_is_removed(client, monkeypatch):
    def fail_midway(source, target, _length):
        target.write(source.read(10))
        raise OSError("disk full")

    album = make_album(client)
    work = client.post("/api/v1/portfolio", json={"project": "作品"}).json()
    monkeypatch.setattr(uploads.shutil, "copyfileobj", fail_midway)
    files = {"files": ("a.png", png(), "image/png")}
    for path in (f"gallery/albums/{album['id']}/photos", f"portfolio/{work['id']}/media"):
        with pytest.raises(OSError):
            client.post(f"/api/v1/{path}", files=files)
    assert media_files() == []


def test_upload_never_reads_whole_file_into_memory(client, monkeypatch):
    from starlette.datastructures import UploadFile

    async def refuse(*_):
        raise AssertionError("不可整檔讀進記憶體")

    monkeypatch.setattr(UploadFile, "read", refuse)
    album = make_album(client)
    assert upload(client, album["id"], ("a.png", png(), "image/png")).status_code == 201


def test_thumbnails_are_made_one_at_a_time(client, monkeypatch):
    running = peak = 0
    real = images.ImageOps.exif_transpose

    def tracked(image):
        nonlocal running, peak
        running += 1
        peak = max(peak, running)
        threading.Event().wait(0.02)
        running -= 1
        return real(image)

    monkeypatch.setattr(images.ImageOps, "exif_transpose", tracked)
    album = make_album(client)
    files = [(f"{i}.png", png(size=(20 + i, 20)), "image/png") for i in range(6)]
    added = upload(client, album["id"], *files).json()["added"]
    with ThreadPoolExecutor(6) as pool:
        responses = list(pool.map(lambda row: client.get(row["thumb_url"]), added))
    assert {response.headers["content-type"] for response in responses} == {"image/webp"}
    assert peak == 1
    assert images._queued == {}


def test_site_stays_responsive_while_database_is_locked(client):
    """上傳等資料庫時，其他頁面不可跟著停住。"""
    work = client.post("/api/v1/portfolio", json={"project": "作品"}).json()
    blocker = sqlite3.connect(get_settings().database_path, isolation_level=None)
    blocker.execute("BEGIN IMMEDIATE")
    try:
        with ThreadPoolExecutor(1) as pool:
            files = {"files": ("a.png", png(), "image/png")}
            pending = pool.submit(client.post, f"/api/v1/portfolio/{work['id']}/media", files=files)
            threading.Event().wait(0.5)
            assert not pending.done()
            assert client.get("/health").elapsed.total_seconds() < 0.5
            assert not pending.done()
            blocker.execute("ROLLBACK")
            assert pending.result(timeout=10).status_code == 201
    finally:
        blocker.close()


def test_album_deleted_during_upload_leaves_no_files(client, monkeypatch):
    from app import gallery

    album = make_album(client)
    real = gallery.commit_new_photos

    def delete_first(*args):
        assert remove_album(client, album["id"]).status_code == 204
        return real(*args)

    monkeypatch.setattr(gallery, "commit_new_photos", delete_first)
    response = upload(client, album["id"], ("a.png", png(), "image/png"))
    assert response.status_code == 404
    assert media_files() == []


# ───────────── 刪除 ─────────────


def test_album_delete_needs_the_current_content(client):
    album = make_album(client)
    first = upload(client, album["id"], ("a.png", png(), "image/png")).json()["added"][0]
    path = f"/api/v1/gallery/albums/{album['id']}"
    seen = client.get(f"{path}/photos").json()["version"]
    # 張數相同，但換成了另一張：使用者沒看過，不可以刪。
    client.post("/api/v1/gallery/photos/delete", json={"ids": [first["id"]]})
    upload(client, album["id"], ("b.png", png("#fff"), "image/png"))
    assert client.delete(path).status_code == 409
    stale = client.delete(path, params={"expected_version": seen})
    assert (stale.status_code, stale.json()["error"]["code"]) == (409, "album_changed")
    now = client.get(f"{path}/photos").json()
    assert now["total"] == 1
    assert client.delete(path, params={"expected_version": now["version"]}).status_code == 204


def test_locked_file_is_deleted_later(client, monkeypatch):
    """Windows 上照片正被開啟時刪不掉：登記起來之後再刪，不能永遠留著。"""
    album = make_album(client)
    photo = upload(client, album["id"], ("a.png", png(), "image/png")).json()["added"][0]
    client.get(photo["thumb_url"])
    stored = media_files()[0]
    real = Path.unlink

    def locked(path, *args, **kwargs):
        if path.name == stored.name:
            raise PermissionError("in use")
        return real(path, *args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(Path, "unlink", locked)
        deleted = client.post("/api/v1/gallery/photos/delete", json={"ids": [photo["id"]]})
        assert deleted.json() == {"deleted": 1}
    assert stored.is_file()
    assert client.get(photo["url"]).status_code == 404
    # 備份只收資料庫還有的照片，已刪除的不會再跟著備份。
    result = create_backup(get_settings())
    assert (result["file_count"], result["missing_files"]) == (1, [])
    purge()
    assert not stored.exists()
    assert not list(get_settings().thumbnail_dir.glob("*.webp"))


def test_files_are_kept_while_backup_is_running(client):
    album = make_album(client)
    photo = upload(client, album["id"], ("a.png", png(), "image/png")).json()["added"][0]
    with media_lock(get_settings(), wait_seconds=5) as acquired:
        assert acquired
        client.post("/api/v1/gallery/photos/delete", json={"ids": [photo["id"]]})
        assert len(media_files()) == 1
    purge()
    assert media_files() == []


# ───────────── 備份 ─────────────


def test_backup_restores_database_and_photos(client, tmp_path):
    album = make_album(client)
    upload(client, album["id"], ("a.png", png(), "image/png"), ("b.png", png("#fff"), "image/png"))
    result = create_backup(get_settings())
    restored = tmp_path / "restored"
    with zipfile.ZipFile(get_settings().backup_dir / result["archive_name"]) as archive:
        archive.extractall(restored)
    manifest = json.loads((restored / "manifest.json").read_text(encoding="utf-8"))
    assert manifest["file_count"] == 3
    for entry in manifest["files"]:
        assert backup_module.sha256_file(restored / entry["path"]) == entry["sha256"]
    database = sqlite3.connect(restored / "flowfolio.db")
    keys = [row[0] for row in database.execute("SELECT storage_key FROM photos")]
    database.close()
    assert len(keys) == 2
    assert all((restored / "media" / key).is_file() for key in keys)


def test_backup_reports_missing_photos(client):
    album = make_album(client)
    photo = upload(client, album["id"], ("a.png", png(), "image/png")).json()["added"][0]
    client.get(photo["thumb_url"])  # 等縮圖做完，檔案才沒有被開啟
    media_files()[0].unlink()
    response = client.post("/api/v1/maintenance/backup")
    assert response.status_code == 200
    assert response.json()["missing_count"] == 1


def test_only_one_backup_runs_at_a_time(client, monkeypatch):
    monkeypatch.setattr(
        backup_module, "media_lock", lambda settings, wait_seconds: media_lock(settings)
    )
    with media_lock(get_settings(), wait_seconds=5) as acquired:
        assert acquired
        with pytest.raises(DomainError) as error:
            create_backup(get_settings())
    assert error.value.status_code == 409


def test_backups_in_the_same_second_do_not_overwrite(client):
    names = {create_backup(get_settings())["archive_name"] for _ in range(3)}
    assert len(names) == 3
    assert {path.name for path in get_settings().backup_dir.iterdir()} == names


def test_web_backups_are_limited_per_day(client):
    for _ in range(5):
        assert client.post("/api/v1/maintenance/backup").status_code == 200
    assert client.post("/api/v1/maintenance/backup").status_code == 429
    # 排程用的指令不受限制。
    assert create_backup(get_settings())["archive_name"]


def test_old_backups_keep_one_per_day_and_never_touch_other_files(client, monkeypatch):
    directory = get_settings().backup_dir
    directory.mkdir(parents=True)
    old = [
        f"flowfolio-backup-202601{day:02d}-{hour}0000-000001.zip"
        for day in range(1, 21)
        for hour in (10, 20)
    ]
    untouched = ["flowfolio-backup-20260101T000000Z.zip", "我的備份.zip"]
    for name in old + untouched:
        (directory / name).write_bytes(b"x")
    create_backup(get_settings())
    names = {path.name for path in directory.iterdir()}
    assert names >= set(untouched)
    kept = sorted(
        name for name in names if name.startswith("flowfolio-backup-202601") and "T" not in name
    )
    # 連同今天共 14 天；每天留最後一份。
    assert kept == [f"flowfolio-backup-202601{day:02d}-200000-000001.zip" for day in range(8, 21)]


def test_complete_backup_outlives_incomplete_ones(client):
    """照片遺失後做的備份不完整，不可以擠掉還救得回照片的那一份。"""
    directory = get_settings().backup_dir
    directory.mkdir(parents=True)
    good = "flowfolio-backup-20260101-100000-000001.zip"
    later = [
        f"flowfolio-backup-202601{day:02d}-200000-000001-incomplete.zip" for day in range(1, 21)
    ]
    for name in [good, *later]:
        (directory / name).write_bytes(b"x")
    album = make_album(client)
    photo = upload(client, album["id"], ("a.png", png(), "image/png")).json()["added"][0]
    client.get(photo["thumb_url"])
    media_files()[0].unlink()
    made = create_backup(get_settings())["archive_name"]
    assert made.endswith("-incomplete.zip")
    names = {path.name for path in directory.iterdir()}
    assert {good, made} <= names
    assert len(names) == 15


def test_backup_that_crosses_midnight_is_kept(client, monkeypatch):
    class Tomorrow(backup_module.date):
        @classmethod
        def today(cls):
            return cls(2099, 1, 1)

    settings = get_settings()
    monkeypatch.setattr(settings, "backup_keep_days", 1)
    monkeypatch.setattr(backup_module, "date", Tomorrow)
    first = create_backup(settings)["archive_name"]
    second = create_backup(settings)["archive_name"]
    assert {path.name for path in settings.backup_dir.iterdir()} == {second} != {first}


def test_expired_backup_that_cannot_be_deleted_does_not_stop_new_ones(client, monkeypatch):
    directory = get_settings().backup_dir
    directory.mkdir(parents=True)
    names = [f"flowfolio-backup-20260101-{hour}0000-000001.zip" for hour in (10, 20)]
    for name in names:
        (directory / name).write_bytes(b"x")
    real = Path.unlink

    def locked(path, missing_ok=False):
        if path.name == names[0]:
            raise PermissionError("in use")
        real(path, missing_ok=missing_ok)

    monkeypatch.setattr(Path, "unlink", locked)
    made = create_backup(get_settings())["archive_name"]
    assert {path.name for path in directory.iterdir()} == {*names, made}


def test_expired_backups_are_removed_even_when_the_disk_is_full(client, monkeypatch):
    directory = get_settings().backup_dir
    directory.mkdir(parents=True)
    for hour in (10, 20):
        (directory / f"flowfolio-backup-20260101-{hour}0000-000001.zip").write_bytes(b"x")
    monkeypatch.setattr(storage.shutil, "disk_usage", lambda _: SimpleNamespace(free=0))
    with pytest.raises(DomainError):
        create_backup(get_settings())
    assert [path.name for path in directory.iterdir()] == [
        "flowfolio-backup-20260101-200000-000001.zip"
    ]


def test_database_from_before_the_gallery_can_be_backed_up(client):
    with sqlite3.connect(get_settings().database_path) as database:
        database.execute("DROP TABLE photos")
    database.close()
    assert create_backup(get_settings())["file_count"] == 1


def test_backup_is_copied_elsewhere(client, tmp_path, monkeypatch):
    settings = get_settings()
    monkeypatch.setattr(settings, "backup_copy_dir", str(tmp_path / "other"))
    result = create_backup(settings)
    assert result["copy_error"] == ""
    copied = tmp_path / "other" / result["archive_name"]
    assert copied.read_bytes() == (settings.backup_dir / result["archive_name"]).read_bytes()

    (tmp_path / "file").write_text("x")
    monkeypatch.setattr(settings, "backup_copy_dir", str(tmp_path / "file" / "no"))
    failed = client.post("/api/v1/maintenance/backup")
    assert (failed.status_code, failed.json()["copy_failed"]) == (200, True)
    # 網頁不顯示本機路徑。
    assert "file" not in failed.json().get("copy_error", "")


def test_health_reports_unreadable_database(client, monkeypatch):
    assert client.get("/health").json()["status"] == "ok"
    monkeypatch.setattr(get_settings(), "data_dir", Path("no-such-directory").resolve())
    broken = client.get("/health")
    assert (broken.status_code, broken.json()["status"]) == (503, "error")


# ───────────── 匯出與匯入 ─────────────


def test_quote_exports_match_totals_and_allow_chinese_numbers(client):
    quote = client.post(
        "/api/v1/quotes",
        json={
            "quote_number": "報價-001",
            "client_name": "=1+1",
            "items": [{"description": "項目", "quantity": "0.5", "unit_price": "101"}],
        },
    ).json()
    csv = client.get(f"/api/v1/quotes/{quote['id']}/export.csv")
    assert csv.status_code == 200
    assert "filename*=UTF-8''%E5%A0%B1%E5%83%B9-001.csv" in csv.headers["content-disposition"]
    lines = csv.content.decode("utf-8-sig").splitlines()
    assert lines[1].endswith(",51")
    assert "'=1+1" in lines[1]
    for text in ("\t=1", " @a", "\r-1", "+1"):
        assert csv_safe(text) == f"'{text}"
    assert "小計,51" in lines
    assert client.get(f"/api/v1/quotes/{quote['id']}/export.pdf").status_code == 200


def test_export_includes_gallery_and_full_progress(client):
    album = make_album(client)
    upload(client, album["id"], ("a.png", png(), "image/png"))
    goal = client.post("/api/v1/goals", json={"title": "目標", "target_value": "100"}).json()
    for value in range(1, 8):
        client.post(f"/api/v1/goals/{goal['id']}/progress", json={"current_value": value})
    exported = client.get("/api/v1/maintenance/export").json()
    assert len(exported["goals"][0]["progress_logs"]) == 7
    assert [row["original_name"] for row in exported["albums"][0]["photos"]] == ["a.png"]


def legacy_source(tmp_path, **categories) -> Path:
    source = tmp_path / "records.json"
    empty = {"works": [], "practice": [], "portfolio": [], "todos": []}
    source.write_text(json.dumps({**empty, **categories}), encoding="utf-8")
    return source


def test_legacy_import_keeps_good_rows_when_one_fails(client, tmp_path):
    works = [{"name": "一"}, {"name": "二", "income": "abc"}, {"name": "三"}, "壞資料"]
    works.append({"name": "四", "income": 10**18})
    with Session(get_engine()) as db:
        report = run_legacy_import(
            db, get_settings(), legacy_source(tmp_path, works=works), dry_run=False
        )
    assert report["categories"]["works"]["imported"] == 2
    assert len(report["errors"]) == 3
    assert {row["name"] for row in client.get("/api/v1/works").json()} == {"一", "三"}


def test_legacy_import_can_be_repeated_after_fixing_the_source(client, tmp_path):
    def run(works, folder="a"):
        (tmp_path / folder).mkdir(exist_ok=True)
        with Session(get_engine()) as db:
            source = legacy_source(tmp_path / folder, works=works)
            report = run_legacy_import(db, get_settings(), source, dry_run=False)
        return report["categories"]["works"]["imported"]

    # 「一」真的有兩筆一樣的紀錄，都要匯入。
    assert run([{"name": "一"}, {"name": "二", "income": "abc"}, {"name": "一"}]) == 2
    fixed = [{"name": "新"}, {"name": "一"}, {"name": "二", "income": 5}, {"name": "一"}]
    assert run(fixed) == 2
    assert run(fixed) == 0
    names = [row["name"] for row in client.get("/api/v1/works").json()]
    assert sorted(names) == sorted(["一", "一", "二", "新"])
    # 另一份來源裡一樣的紀錄是另外發生的，照樣匯入。
    assert run([{"name": "一"}, {"name": "丙"}], "b") == 2


def test_legacy_import_skips_repeated_and_broken_images(client, tmp_path):
    (tmp_path / "a.png").write_bytes(png())
    (tmp_path / "broken.png").write_bytes(png()[:40])
    rows = [
        {"project": "重複", "images": ["a.png", "a.png"]},
        {"project": "壞圖", "images": ["broken.png"]},
        {"project": "後面", "images": ["a.png"]},
    ]
    with Session(get_engine()) as db:
        report = run_legacy_import(
            db, get_settings(), legacy_source(tmp_path, portfolio=rows), tmp_path, dry_run=False
        )
    assert report["categories"]["portfolio"]["imported"] == 2
    items = {row["project"]: len(row["media"]) for row in client.get("/api/v1/portfolio").json()}
    assert items == {"重複": 1, "後面": 1}
    assert len(media_files()) == 2


def test_legacy_preview_does_not_create_database(tmp_path):
    data_dir = tmp_path / "data"
    source = legacy_source(tmp_path, works=[{"name": "一"}])
    command = [sys.executable, str(SCRIPTS / "legacy_import.py"), "--dry-run"]
    command += ["--source", str(source), "--data-dir", str(data_dir)]
    command += ["--report", str(tmp_path / "report.json")]
    subprocess.run(command, check=True, capture_output=True)
    report = json.loads((tmp_path / "report.json").read_text(encoding="utf-8"))
    assert report["categories"]["works"]["would_import"] == 1
    assert not data_dir.exists()
