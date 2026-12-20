"""HEIC／HEIF（iPhone 照片）：原檔照存、驗證、縮圖、限制與安全保護。"""

from __future__ import annotations

import io
from datetime import date

import pillow_heif
import pytest
from app.core.config import get_settings
from app.infrastructure import heif, images, uploads
from PIL import Image

pillow_heif.register_heif_opener()  # 只為了在測試裡用 Pillow 編出 HEIC；應用程式本身不註冊


def heic(size=(96, 64), stamp="2025:05:06 07:08:09", orientation=None, color="#aa5500") -> bytes:
    exif = Image.Exif()
    if stamp:
        exif.get_ifd(0x8769)[36867] = stamp  # DateTimeOriginal
    if orientation:
        exif[0x0112] = orientation
    stream = io.BytesIO()
    Image.new("RGB", size, color).save(stream, format="HEIF", exif=exif.tobytes(), quality=60)
    return stream.getvalue()


def with_brand(data: bytes, major: bytes) -> bytes:
    return data[:8] + major + data[12:]


def make_album(client):
    return client.post("/api/v1/gallery/albums", json={"name": "風景"}).json()


def upload(client, album_id, *files):
    return client.post(
        f"/api/v1/gallery/albums/{album_id}/photos", files=[("files", file) for file in files]
    )


def test_gallery_keeps_the_original_and_serves_webp_previews(client):
    original = heic((4032, 3024))
    album = make_album(client)
    # 瀏覽器常把 .HEIC.heif 回報成空類型；以內容判斷。
    for label in ("", "image/heif", "application/octet-stream", "image/heic-sequence"):
        response = upload(client, album["id"], ("IMG_4984.HEIC.heif", original + b"", label))
        assert response.status_code == 201, response.text
    photos = client.get(f"/api/v1/gallery/albums/{album['id']}/photos").json()["items"]
    assert len(photos) == 1  # 同一張只存一次
    photo = photos[0]
    assert photo["mime_type"] == "image/heic"
    assert photo["original_name"] == "IMG_4984.HEIC.heif"
    assert photo["taken_date"] == date(2025, 5, 6).isoformat()
    assert photo["size_bytes"] == len(original)
    stored = next((get_settings().media_dir / "gallery" / album["id"]).iterdir())
    assert stored.suffix == ".heic" and stored.read_bytes() == original
    sizes = {"thumb": (160, 120), "card": (800, 600), "view": (1600, 1200)}
    for name, size in sizes.items():
        response = client.get(photo[f"{name}_url"])
        assert response.headers["content-type"] == "image/webp"
        with Image.open(io.BytesIO(response.content)) as preview:
            assert preview.size == size
    download = client.get(photo["url"])
    assert download.content == original
    assert download.headers["content-type"] == "image/heic"
    assert download.headers["content-disposition"].startswith("attachment")


def test_portfolio_accepts_heic(client):
    item = client.post("/api/v1/portfolio", json={"date": "2026-11-02", "project": "手機"}).json()
    data = heic()
    response = client.post(
        f"/api/v1/portfolio/{item['id']}/media", files={"files": ("a.heic", data, "image/heic")}
    )
    assert response.status_code == 201, response.text
    media = response.json()["added"][0]
    assert media["mime_type"] == "image/heic"
    assert client.get(media["url"]).content == data
    assert client.get(media["view_url"]).headers["content-type"] == "image/webp"


def test_orientation_is_applied_once(client):
    album = make_album(client)
    response = upload(client, album["id"], ("r.heic", heic((96, 64), orientation=6), "image/heic"))
    photo = response.json()["added"][0]
    with Image.open(io.BytesIO(client.get(photo["view_url"]).content)) as preview:
        assert preview.size == (64, 96)


def test_brands_decide_the_stored_type():
    data = heic()
    assert heif.heif_mime(io.BytesIO(data)) == "image/heic"
    assert heif.heif_mime(io.BytesIO(with_brand(data, b"mif1"))) == "image/heif"
    assert heif.heif_mime(io.BytesIO(with_brand(data, b"msf1"))) == "image/heif-sequence"
    assert heif.heif_mime(io.BytesIO(with_brand(data, b"hevc"))) == "image/heic-sequence"
    for refused in (b"avif", b"avis", b"isom", b"mp42", b"qt  "):
        with pytest.raises(ValueError):
            heif.heif_mime(io.BytesIO(with_brand(data, refused)))
    # compatible brands 裡藏 avif 也要擋；長度沒有對齊四位元組也不收。
    with pytest.raises(ValueError):
        heif.heif_mime(io.BytesIO(data.replace(b"miaf", b"avif", 1)))
    with pytest.raises(ValueError):  # 影片品牌藏在相容品牌裡也不收
        heif.heif_mime(io.BytesIO(data.replace(b"miaf", b"qt  ", 1)))
    with pytest.raises(ValueError):
        heif.heif_mime(io.BytesIO(b"\x00\x00\x00\x15ftypheic" + b"\0" * 20))


@pytest.mark.parametrize("make_bad", ["truncated", "text", "avif", "mp4"])
def test_bad_heic_is_rejected_and_nothing_is_kept(client, make_bad):
    data = heic()
    bad = {
        "truncated": data[: len(data) // 2],
        "text": b"hello" * 100,
        "avif": with_brand(data, b"avif"),
        "mp4": with_brand(data, b"mp42"),
    }[make_bad]
    album = make_album(client)
    response = upload(client, album["id"], ("bad.heic", bad, "image/heic"))
    assert response.status_code == 422
    assert not any(get_settings().media_dir.rglob("*.heic"))


def test_truncated_jpeg_is_reported_as_incomplete(client):
    stream = io.BytesIO()
    Image.new("RGB", (400, 400), "#123456").save(stream, format="JPEG")
    cut = stream.getvalue()[:-200]
    album = make_album(client)
    response = upload(client, album["id"], ("cut.jpg", cut, "image/jpeg"))
    assert response.status_code == 422
    assert "不完整" in response.json()["error"]["message"]


def test_heic_file_size_limit_and_memory_budget(client, monkeypatch):
    from app.infrastructure import memory

    album = make_album(client)
    with monkeypatch.context() as patch:
        patch.setattr(heif, "HEIF_MAX_BYTES", 100)
        response = upload(client, album["id"], ("big.heic", heic(), "image/heic"))
        assert (response.status_code, response.json()["error"]["code"]) == (413, "file_too_large")
    with monkeypatch.context() as patch:
        patch.setattr(memory, "budget_bytes", lambda: 1000)
        response = upload(client, album["id"], ("big.heic", heic(), "image/heic"))
        assert (response.status_code, response.json()["error"]["code"]) == (422, "media_memory")


def test_memory_is_checked_before_the_image_is_decoded(monkeypatch):
    from app.infrastructure import memory

    monkeypatch.setattr(memory, "budget_bytes", lambda: 1000)
    loaded = []
    real = pillow_heif.HeifImage.load
    monkeypatch.setattr(pillow_heif.HeifImage, "load", lambda self: loaded.append(1) or real(self))
    with pytest.raises(uploads.DomainError) as error:
        uploads.inspect_image(io.BytesIO(heic()))
    assert error.value.code == "media_memory" and not loaded


def test_file_size_is_checked_before_open_heif_reads_the_whole_file(monkeypatch):
    from app.infrastructure import memory

    monkeypatch.setattr(memory, "budget_bytes", lambda: 0)
    opened = []
    real_open = pillow_heif.open_heif
    monkeypatch.setattr(
        heif.pillow_heif, "open_heif", lambda *a, **k: opened.append(1) or real_open(*a, **k)
    )
    with pytest.raises(uploads.DomainError) as error:
        uploads.inspect_image(io.BytesIO(heic()))
    assert error.value.code == "media_memory" and not opened


def test_every_heic_decode_holds_the_large_image_slot(client, monkeypatch):
    held = []
    real = pillow_heif.open_heif

    def spy(*args, **kwargs):
        held.append(images._large_decode.locked())
        return real(*args, **kwargs)

    monkeypatch.setattr(heif.pillow_heif, "open_heif", spy)
    uploads.inspect_image(io.BytesIO(heic()))
    path = get_settings().thumbnail_dir.parent / "x.heic"
    path.write_bytes(heic())
    assert images.request_variants(get_settings(), "abc", path).result()
    assert len(held) == 2 and all(held)
    assert not images._large_decode.locked()


def test_libheif_security_limits_stay_on():
    assert pillow_heif.options.DISABLE_SECURITY_LIMITS is False
    assert not (pillow_heif.options.THUMBNAILS or pillow_heif.options.AUX_IMAGES)
    assert not pillow_heif.options.DEPTH_IMAGES
    # 不全域註冊給 Pillow 用的白名單：只靠 formats 限定時，HEIC 不會被其他地方打開。
    with pytest.raises(Image.UnidentifiedImageError):
        Image.open(io.BytesIO(heic()), formats=images.IMAGE_FORMATS)


def test_failed_preview_is_503_not_the_heic_original(client):
    album = make_album(client)
    photo = upload(client, album["id"], ("a.heic", heic(), "image/heic")).json()["added"][0]
    settings = get_settings()
    assert client.get(photo["thumb_url"]).status_code == 200  # 等背景縮圖做完再清掉
    for path in settings.thumbnail_dir.iterdir():
        path.unlink()
    next(settings.media_dir.rglob("*.heic")).write_bytes(b"broken")
    response = client.get(photo["thumb_url"])
    assert response.status_code == 503
    assert response.headers["cache-control"] == "no-store"
    assert response.json()["error"]["code"] == "preview_unavailable"
    # 預覽失敗時原檔仍可下載；play 也不會把 HEIC 當成可內嵌播放。
    assert client.get(photo["url"]).content == b"broken"
    assert "attachment" in client.get(f"{photo['url']}?variant=play").headers["content-disposition"]


def test_image_suffixes_come_from_one_table():
    assert set(uploads.ALLOWED_TYPES.values()) <= uploads.IMAGE_SUFFIXES
    assert {".jpg", ".jpeg", ".png", ".webp", ".heic", ".heif"} <= uploads.IMAGE_SUFFIXES
    assert set(heif.HEIF_MIMES) <= set(uploads.ALLOWED_TYPES)


def test_backup_stores_heic_without_recompressing(client, tmp_path):
    from app.infrastructure.backup import create_backup

    album = make_album(client)
    original = heic()
    upload(client, album["id"], ("a.heic", original, "image/heic"))
    result = create_backup(get_settings())
    import zipfile

    with zipfile.ZipFile(get_settings().backup_dir / result["archive_name"]) as archive:
        entry = next(info for info in archive.infolist() if info.filename.endswith(".heic"))
        assert entry.compress_type == zipfile.ZIP_STORED
        assert archive.read(entry) == original
