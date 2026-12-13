from __future__ import annotations

import io
from pathlib import Path

from app.core.config import get_settings
from app.db.models import AppSetting
from app.db.session import get_engine
from app.infrastructure.files import PENDING_DELETE, adopt_old_markers, purge_marked_files
from PIL import Image
from sqlalchemy import select
from sqlalchemy.orm import Session


def png(color="#0f766e", size=(12, 12)) -> bytes:
    stream = io.BytesIO()
    Image.new("RGB", size, color).save(stream, format="PNG")
    return stream.getvalue()


def jpeg_with_date(stamp: str, color="#aa5500") -> bytes:
    image = Image.new("RGB", (20, 20), color)
    exif = Image.Exif()
    exif.get_ifd(0x8769)[36867] = stamp  # DateTimeOriginal
    stream = io.BytesIO()
    image.save(stream, format="JPEG", exif=exif)
    return stream.getvalue()


def test_files_in_use_are_deleted_later(client, monkeypatch):
    # Windows 上有人正在下載或播放時刪不掉：記下來，放開後重試。
    album = make_album(client)
    photo = upload(client, album["id"], ("a.png", png(), "image/png")).json()["added"][0]
    stored = next((get_settings().media_dir / "gallery" / album["id"]).iterdir())
    real_unlink = Path.unlink

    def busy(path, *args, **kwargs):
        if path.name == stored.name:
            raise PermissionError("in use")
        return real_unlink(path, *args, **kwargs)

    monkeypatch.setattr(Path, "unlink", busy)
    removed = client.post("/api/v1/gallery/photos/delete", json={"ids": [photo["id"]]})
    assert removed.json() == {"deleted": 1}
    assert stored.is_file() and len(purge_and_list()) == 1

    monkeypatch.undo()
    assert purge_and_list() == [] and not stored.exists()


def purge_and_list() -> list[str]:
    with Session(get_engine()) as db:
        purge_marked_files(db, get_settings())
        keys = select(AppSetting.key).where(AppSetting.key.startswith(PENDING_DELETE))
        return list(db.scalars(keys))


def test_markers_from_the_previous_version_are_adopted(client):
    # 上一版把待刪檔案記在 pending-delete/；升級後要接著清，不能變成沒人管的檔案。
    settings = get_settings()
    key = "gallery/old-album/old-photo.poster.jpg"
    leftover = settings.media_dir / key
    leftover.parent.mkdir(parents=True)
    leftover.write_bytes(b"x")
    folder = settings.resolved_data_dir / "pending-delete"
    folder.mkdir()
    (folder / "marker").write_text(key, encoding="utf-8")
    with Session(get_engine()) as db:
        adopt_old_markers(db, settings)
    assert not folder.exists()
    assert purge_and_list() == [] and not leftover.exists()


def make_album(client, name="日常"):
    created = client.post("/api/v1/gallery/albums", json={"name": name})
    assert created.status_code == 201
    return created.json()


def remove_album(client, album_id: str):
    path = f"/api/v1/gallery/albums/{album_id}"
    seen = client.get(f"{path}/photos").json()["version"]
    return client.delete(path, params={"expected_version": seen})


def upload(client, album_id, *files):
    return client.post(
        f"/api/v1/gallery/albums/{album_id}/photos",
        files=[("files", file) for file in files],
    )


def test_album_crud_and_unique_name(client):
    album = make_album(client, "  食物  ")
    assert album["name"] == "食物"
    assert album["photo_count"] == 0
    assert album["covers"] == []

    assert client.post("/api/v1/gallery/albums", json={"name": "食物"}).status_code == 409
    assert client.post("/api/v1/gallery/albums", json={"name": "   "}).status_code == 422

    renamed = client.patch(f"/api/v1/gallery/albums/{album['id']}", json={"name": "美食"})
    assert renamed.status_code == 200
    assert renamed.json()["name"] == "美食"
    other = make_album(client, "旅行")
    clash = client.patch(f"/api/v1/gallery/albums/{other['id']}", json={"name": "美食"})
    assert clash.status_code == 409
    assert client.patch("/api/v1/gallery/albums/missing", json={"name": "x"}).status_code == 404

    assert [row["name"] for row in client.get("/api/v1/gallery/albums").json()] == ["美食", "旅行"]
    assert remove_album(client, other["id"]).status_code == 204
    assert [row["name"] for row in client.get("/api/v1/gallery/albums").json()] == ["美食"]


def test_upload_lists_by_taken_date_and_serves_variants(client):
    album = make_album(client)
    response = upload(
        client,
        album["id"],
        ("old.jpg", jpeg_with_date("2025:03:04 10:20:30"), "image/jpeg"),
        ("new.jpg", jpeg_with_date("2026:10:12 08:00:00"), "image/jpeg"),
        ("none.png", png(), "image/png"),
    )
    assert response.status_code == 201
    body = response.json()
    assert len(body["added"]) == 3
    assert body["album"]["photo_count"] == 3
    dates = {row["original_name"]: row["taken_date"] for row in body["added"]}
    assert dates["old.jpg"] == "2025-03-04"
    assert dates["new.jpg"] == "2026-10-12"
    assert dates["none.png"]  # 沒有 EXIF 時用上傳當天

    listed = client.get(f"/api/v1/gallery/albums/{album['id']}/photos").json()
    assert listed["total"] == 3
    taken = [row["taken_date"] for row in listed["items"]]
    assert taken == sorted(taken, reverse=True)
    assert listed["items"][-1]["original_name"] == "old.jpg"

    photo = body["added"][0]
    original = client.get(photo["url"])
    assert original.status_code == 200
    assert "immutable" in original.headers["cache-control"]
    for name in ("thumb", "card", "view"):
        variant = client.get(photo[f"{name}_url"])
        assert variant.status_code == 200
        assert variant.headers["content-type"] == "image/webp"
    assert len(list(get_settings().thumbnail_dir.glob(f"{photo['id']}_*.webp"))) == 3


def test_photos_are_paged(client):
    album = make_album(client)
    upload(
        client, album["id"], *[(f"{i}.png", png(size=(12 + i, 12)), "image/png") for i in range(5)]
    )
    first = client.get(f"/api/v1/gallery/albums/{album['id']}/photos?limit=2&offset=0").json()
    second = client.get(f"/api/v1/gallery/albums/{album['id']}/photos?limit=2&offset=2").json()
    third = client.get(f"/api/v1/gallery/albums/{album['id']}/photos?limit=2&offset=4").json()
    assert (len(first["items"]), len(second["items"]), len(third["items"])) == (2, 2, 1)
    assert first["total"] == 5
    ids = [row["id"] for page in (first, second, third) for row in page["items"]]
    assert len(set(ids)) == 5
    assert client.get("/api/v1/gallery/albums/missing/photos").status_code == 404


def test_album_cover_uses_newest_photos_and_caps_at_six(client):
    album = make_album(client)
    upload(
        client,
        album["id"],
        ("a.jpg", jpeg_with_date("2020:01:01 00:00:00"), "image/jpeg"),
        *[
            (f"{i}.jpg", jpeg_with_date("2026:05:05 00:00:00", (i * 40, 0, 0)), "image/jpeg")
            for i in range(6)
        ],
    )
    row = client.get("/api/v1/gallery/albums").json()[0]
    assert row["photo_count"] == 7
    assert len(row["covers"]) == 6
    assert all(cover["taken_date"] == "2026-05-05" for cover in row["covers"])


def test_upload_validation_rolls_back_whole_batch(client):
    album = make_album(client)
    bad_type = upload(
        client,
        album["id"],
        ("ok.png", png(), "image/png"),
        ("note.txt", b"hello", "text/plain"),
    )
    assert bad_type.status_code == 422
    assert bad_type.json()["error"]["code"] == "invalid_media_type"
    broken = upload(client, album["id"], ("fake.png", b"not an image", "image/png"))
    assert broken.status_code == 422
    assert upload(client, "missing", ("ok.png", png(), "image/png")).status_code == 404

    assert client.get(f"/api/v1/gallery/albums/{album['id']}/photos").json()["total"] == 0
    assert not list((get_settings().media_dir / "gallery").rglob("*.png"))


def test_upload_limits_files_per_request(client):
    album = make_album(client)
    files = [(f"{i}.png", png(), "image/png") for i in range(51)]
    response = upload(client, album["id"], *files)
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "too_many_files"


def test_delete_photos_removes_files_and_variants(client):
    album = make_album(client)
    added = upload(
        client, album["id"], ("a.png", png(), "image/png"), ("b.png", png("#fff"), "image/png")
    ).json()["added"]
    for photo in added:
        client.get(photo["thumb_url"])
    settings = get_settings()
    assert len(list((settings.media_dir / "gallery").rglob("*.png"))) == 2

    deleted = client.post("/api/v1/gallery/photos/delete", json={"ids": [added[0]["id"], "nope"]})
    assert deleted.json() == {"deleted": 1}
    assert client.get(added[0]["url"]).status_code == 404
    assert client.get(added[1]["url"]).status_code == 200
    assert not list(settings.thumbnail_dir.glob(f"{added[0]['id']}_*.webp"))
    assert len(list((settings.media_dir / "gallery").rglob("*.png"))) == 1
    assert client.post("/api/v1/gallery/photos/delete", json={"ids": []}).status_code == 422


def test_delete_album_removes_all_photos_and_files(client):
    album = make_album(client)
    added = upload(
        client, album["id"], ("a.png", png(), "image/png"), ("b.png", png("#fff"), "image/png")
    ).json()["added"]
    client.get(added[0]["thumb_url"])
    assert remove_album(client, album["id"]).status_code == 204
    settings = get_settings()
    assert not list((settings.media_dir / "gallery").rglob("*.png"))
    assert not list(settings.thumbnail_dir.glob("*.webp"))
    assert client.get(added[1]["url"]).status_code == 404
    assert client.get(f"/api/v1/gallery/albums/{album['id']}/photos").status_code == 404


def test_gallery_does_not_touch_portfolio(client):
    album = make_album(client)
    upload(client, album["id"], ("a.png", png(), "image/png"))
    assert client.get("/api/v1/portfolio").json() == []


def test_album_names_and_upload_by_album_name(client):
    make_album(client, "日常")
    make_album(client, "食物")
    assert client.get("/api/v1/gallery/album-names").json() == ["日常", "食物"]

    response = client.post(
        "/api/v1/gallery/upload",
        data={"album": " 食物 "},
        files=[
            ("files", ("a.jpg", jpeg_with_date("2026:03:04 10:00:00"), "image/jpeg")),
            ("files", ("b.png", png(), "image/png")),
        ],
    )
    assert response.status_code == 201
    assert response.json() == {"album": "食物", "added": 2, "skipped": 0, "photo_count": 2}
    albums = {row["name"]: row for row in client.get("/api/v1/gallery/albums").json()}
    assert albums["食物"]["photo_count"] == 2
    assert albums["日常"]["photo_count"] == 0
    assert "2026-03-04" in {cover["taken_date"] for cover in albums["食物"]["covers"]}


def test_upload_by_name_rejects_unknown_album(client):
    response = client.post(
        "/api/v1/gallery/upload",
        data={"album": "不存在"},
        files=[("files", ("a.png", png(), "image/png"))],
    )
    assert response.status_code == 404
    assert response.json()["error"]["code"] == "album_not_found"


def test_unlabeled_upload_is_detected_from_content(client):
    """iOS 捷徑可能不帶格式；改看內容判斷並存成正確副檔名與格式。"""
    for index, content_type in enumerate(("application/octet-stream", "")):
        album = make_album(client, f"相簿{index}")
        response = upload(
            client,
            album["id"],
            ("blob", jpeg_with_date("2025:01:02 03:04:05"), content_type),
            ("blob2", png(), content_type),
        )
        assert response.status_code == 201, response.text
        added = response.json()["added"]
        assert [row["mime_type"] for row in added] == ["image/jpeg", "image/png"]
        assert added[0]["taken_date"] == "2025-01-02"
    suffixes = {path.suffix for path in (get_settings().media_dir / "gallery").rglob("*.*")}
    assert suffixes == {".jpg", ".png"}


def test_unlabeled_non_image_is_still_rejected(client):
    album = make_album(client)
    response = upload(client, album["id"], ("note", b"hello world", "application/octet-stream"))
    assert response.status_code == 422
    assert upload(client, album["id"], ("n.txt", png(), "text/plain")).status_code == 422
    assert client.get(f"/api/v1/gallery/albums/{album['id']}/photos").json()["total"] == 0


def test_stored_original_is_byte_identical_and_not_recompressed(client):
    """上傳的圖片以原始位元組存檔：不重新編碼、不縮小。"""
    album = make_album(client)
    stream = io.BytesIO()
    Image.effect_noise((600, 400), 60).convert("RGB").save(stream, format="JPEG", quality=95)
    original = stream.getvalue()
    added = upload(client, album["id"], ("big.jpg", original, "image/jpeg")).json()["added"][0]
    assert added["size_bytes"] == len(original)
    served = client.get(added["url"])
    assert served.content == original
    assert Image.open(io.BytesIO(served.content)).size == (600, 400)


def test_concurrent_single_file_uploads_all_succeed(client):
    """前端會一張一個請求、同時送出幾張；同時進來也不能漏或壞。"""
    from concurrent.futures import ThreadPoolExecutor

    album = make_album(client)
    colors = ["#0f766e", "#aa5500", "#334455", "#884422", "#112233", "#778899"]
    with ThreadPoolExecutor(3) as pool:
        responses = list(
            pool.map(
                lambda item: upload(
                    client, album["id"], (f"p{item[0]}.png", png(item[1]), "image/png")
                ),
                enumerate(colors),
            )
        )
    assert [response.status_code for response in responses] == [201] * len(colors)
    listing = client.get(f"/api/v1/gallery/albums/{album['id']}/photos").json()
    assert listing["total"] == len(colors)
    media = get_settings().media_dir / "gallery" / album["id"]
    assert len(list(media.iterdir())) == len(colors)


def test_identical_file_is_stored_once_per_album(client):
    """斷線重試或重選同一批：同一相簿不存第二份，別的相簿照常存。"""
    album = make_album(client)
    first = upload(client, album["id"], ("a.png", png(), "image/png")).json()
    assert (len(first["added"]), first["skipped"]) == (1, 0)
    again = upload(
        client,
        album["id"],
        ("renamed.png", png(), "image/png"),
        ("b.png", png("#aa5500"), "image/png"),
        ("b-copy.png", png("#aa5500"), "image/png"),
    )
    assert again.status_code == 201
    assert (len(again.json()["added"]), again.json()["skipped"]) == (1, 2)
    assert again.json()["album"]["photo_count"] == 2
    media = get_settings().media_dir / "gallery" / album["id"]
    assert len(list(media.iterdir())) == 2

    other = make_album(client, "旅行")
    assert upload(client, other["id"], ("a.png", png(), "image/png")).json()["skipped"] == 0


def test_concurrent_identical_uploads_store_one(client):
    from concurrent.futures import ThreadPoolExecutor

    album = make_album(client)
    with ThreadPoolExecutor(3) as pool:
        responses = list(
            pool.map(lambda _: upload(client, album["id"], ("a.png", png(), "image/png")), range(6))
        )
    assert [response.status_code for response in responses] == [201] * 6
    assert sum(len(response.json()["added"]) for response in responses) == 1
    assert client.get(f"/api/v1/gallery/albums/{album['id']}/photos").json()["total"] == 1
    assert len(list((get_settings().media_dir / "gallery" / album["id"]).iterdir())) == 1


def test_missing_stored_file_does_not_break_upload(client):
    """比對時舊檔案不在了（遺失或剛好被刪）：照常存新的。"""
    album = make_album(client)
    photo = upload(client, album["id"], ("a.png", png(), "image/png")).json()["added"][0]
    client.get(photo["thumb_url"])  # 等縮圖做完，檔案才沒有被開啟
    media = get_settings().media_dir / "gallery" / album["id"]
    next(media.iterdir()).unlink()
    again = upload(client, album["id"], ("a.png", png(), "image/png"))
    assert again.status_code == 201
    assert (len(again.json()["added"]), again.json()["skipped"]) == (1, 0)


def test_large_file_is_accepted_and_kept_as_is(client):
    """單張沒有檔案大小上限（尺寸上限仍在）。"""
    album = make_album(client)
    stream = io.BytesIO()
    Image.effect_noise((3200, 3200), 100).save(stream, format="PNG")
    original = stream.getvalue()
    assert len(original) > 8 * 1024 * 1024
    response = upload(client, album["id"], ("big.png", original, "image/png"))
    assert response.status_code == 201, response.text
    added = response.json()["added"][0]
    assert added["size_bytes"] == len(original)
    assert client.get(added["url"]).content == original
