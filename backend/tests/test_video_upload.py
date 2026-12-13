from __future__ import annotations

import asyncio
import json
import os
import shutil
import subprocess
import time
import zipfile
from pathlib import Path

import pytest
from app import video_uploads
from app.core.config import get_settings
from app.core.errors import DomainError
from app.db.session import get_engine
from app.infrastructure import video as video_tools
from app.video_uploads import append_chunk, cleanup_stale
from fastapi.testclient import TestClient
from PIL import Image
from sqlalchemy.orm import Session
from starlette.requests import ClientDisconnect

pytestmark = pytest.mark.skipif(
    not (shutil.which("ffmpeg") and shutil.which("ffprobe")), reason="需要 ffmpeg"
)

API = "/api/v1/gallery"


def make_video(folder: Path, name: str, *extra: str, codec="libx264", size="64x48") -> bytes:
    target = folder / name
    # 多一個輸入（聲音）要放在輸出參數前面。
    inputs, output = (list(extra[:4]), extra[4:]) if extra[:2] == ("-f", "lavfi") else ([], extra)
    subprocess.run(
        ["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", f"testsrc=size={size}:rate=10:d=2"]
        + inputs
        + ["-c:v", codec, "-pix_fmt", "yuv420p", *output, str(target)],
        check=True,
        capture_output=True,
    )
    return target.read_bytes()


@pytest.fixture(scope="module")
def clips(tmp_path_factory) -> dict[str, bytes]:
    folder = tmp_path_factory.mktemp("clips")
    apple = "com.apple.quicktime.creationdate=2025-03-04T23:30:00+0800"
    hdr = "colorprim=bt2020:transfer=arib-std-b67:colormatrix=bt2020nc:log-level=none"
    return {
        "mp4": make_video(folder, "a.mp4", "-metadata", "creation_time=2026-05-06T02:00:00Z"),
        "mov": make_video(
            folder, "b.mov", "-movflags", "use_metadata_tags", "-metadata", apple, size="96x54"
        ),
        "mpeg4": make_video(folder, "c.mp4", codec="mpeg4"),
        # 聲音格式不在解碼器白名單裡（新手機、部分 Android 會用不常見的聲音格式）。
        "other_audio": make_video(
            folder, "e.mp4", "-f", "lavfi", "-i", "sine=d=2", "-c:a", "ac3", "-shortest"
        ),
        "hdr": make_video(folder, "d.mp4", "-x265-params", hdr, "-tag:v", "hvc1", codec="libx265"),
    }


@pytest.fixture
def roomy(monkeypatch):
    monkeypatch.setenv("FLOWFOLIO_VIDEO_MIN_FREE_BYTES", "0")
    monkeypatch.setenv("FLOWFOLIO_VIDEO_UPLOAD_NETWORK", "any")


@pytest.fixture
def video_client(roomy, client):
    return client


def make_album(client, name="日常"):
    return client.post(f"{API}/albums", json={"name": name}).json()["id"]


def remove_album(client, album_id):
    version = client.get(f"{API}/albums/{album_id}/photos").json()["version"]
    return client.delete(f"{API}/albums/{album_id}", params={"expected_version": version})


def start(client, album_id, filename, size):
    return client.post(
        f"{API}/albums/{album_id}/video-uploads", json={"filename": filename, "size": size}
    )


def put(client, upload_id, offset, data):
    return client.put(f"{API}/video-uploads/{upload_id}?offset={offset}", content=data)


def send(client, album_id, filename, data, chunk=1000):
    upload_id = start(client, album_id, filename, len(data)).json()["upload_id"]
    for offset in range(0, len(data), chunk):
        response = put(client, upload_id, offset, data[offset : offset + chunk])
        assert response.status_code == 200, response.text
    return upload_id, client.post(f"{API}/video-uploads/{upload_id}/complete")


def stored_files(album_id):
    folder = get_settings().media_dir / "gallery" / album_id
    return sorted(path.name for path in folder.iterdir()) if folder.is_dir() else []


def test_chunked_upload_stores_original_and_serves_poster_and_ranges(video_client, clips):
    client = video_client
    album = make_album(client)
    capability = client.get(f"{API}/video-upload").json()
    assert capability == {"available": True, "allowed": True, "max_bytes": 2 * 1024**3}

    data = clips["mp4"]
    upload_id = start(client, album, "海邊.MP4", len(data)).json()["upload_id"]
    assert put(client, upload_id, 0, data[:700]).json() == {"received": 700}
    wrong = put(client, upload_id, 0, data[:700])
    assert wrong.status_code == 409
    assert client.get(f"{API}/video-uploads/{upload_id}").json() == {
        "received": 700,
        "size": len(data),
    }
    early = client.post(f"{API}/video-uploads/{upload_id}/complete")
    assert early.status_code == 409 and early.json()["error"]["code"] == "upload_incomplete"
    assert put(client, upload_id, 700, data[700:]).json() == {"received": len(data)}

    done = client.post(f"{API}/video-uploads/{upload_id}/complete")
    assert done.status_code == 201, done.text
    body = done.json()
    video = body["added"][0]
    assert body["skipped"] == 0 and body["album"]["photo_count"] == 1
    assert video["kind"] == "video"
    assert video["original_name"] == "海邊.MP4"
    assert video["mime_type"] == "video/mp4"
    assert video["video_codec"] == "h264"
    assert (video["width"], video["height"]) == (64, 48)
    assert 1900 <= video["duration_ms"] <= 2100
    assert video["taken_date"] == "2026-05-06"
    # 回應遺失時前端會再呼叫一次：結果相同、不會多一支。
    assert client.post(f"{API}/video-uploads/{upload_id}/complete").json() == body

    original = client.get(video["url"])
    assert original.content == data  # 原檔一個位元組都沒動
    assert original.headers["content-disposition"].startswith("attachment")
    thumb = client.get(video["thumb_url"])
    assert thumb.headers["content-type"] == "image/webp"
    part = client.get(video["play_url"], headers={"Range": "bytes=100-199"})
    assert part.status_code == 206 and part.content == data[100:200]
    assert part.headers["content-type"] == "video/mp4"
    assert "content-disposition" not in part.headers
    assert not list(get_settings().upload_dir.glob("*.part"))


def test_apple_creation_date_and_listing_mixed_with_photos(video_client, clips):
    client = video_client
    album = make_album(client)
    _, done = send(client, album, "IMG_1.MOV", clips["mov"])
    video = done.json()["added"][0]
    assert video["mime_type"] == "video/quicktime"
    assert video["taken_date"] == "2025-03-04"  # 用拍攝當地日期，不換成 UTC
    assert client.get(video["play_url"]).headers["content-type"] == "video/mp4"
    listed = client.get(f"{API}/albums/{album}/photos").json()
    assert [row["kind"] for row in listed["items"]] == ["video"]
    assert client.get(f"{API}/albums").json()[0]["covers"][0]["kind"] == "video"


def test_hdr_video_gets_a_real_poster(video_client, clips):
    client = video_client
    _, done = send(client, make_album(client), "hdr.mp4", clips["hdr"])
    video = done.json()["added"][0]
    assert video["video_codec"] == "hevc"
    posters = list(get_settings().media_dir.rglob("*.poster.jpg"))
    with Image.open(posters[0]) as image:
        assert image.size == (64, 48)  # 預設圖是 640x360


def test_unusual_audio_track_does_not_reject_the_video(video_client, clips):
    client = video_client
    _, done = send(client, make_album(client), "e.mp4", clips["other_audio"])
    assert done.status_code == 201, done.text
    assert done.json()["added"][0]["video_codec"] == "h264"


def test_duplicate_video_is_skipped_without_leftover_files(video_client, clips):
    client = video_client
    album = make_album(client)
    send(client, album, "a.mp4", clips["mp4"])
    _, again = send(client, album, "copy.mp4", clips["mp4"])
    assert again.json()["skipped"] == 1 and again.json()["added"] == []
    assert len(stored_files(album)) == 2  # 影片和封面


@pytest.mark.parametrize(
    ("name", "content"),
    [
        ("junk.mp4", os.urandom(4096)),
        ("list.mp4", b"#EXTM3U\n#EXTINF:1,\nfile:///C:/Windows/win.ini\n#EXT-X-ENDLIST\n"),
        ("photo.mov", b"\xff\xd8\xff\xe0" + bytes(2000)),
    ],
    ids=["junk", "playlist", "jpeg"],
)
def test_disguised_content_is_rejected_and_cleaned(video_client, name, content):
    client = video_client
    album = make_album(client)
    upload_id, done = send(client, album, name, content)
    assert done.status_code == 422
    assert done.json()["error"]["code"] == "invalid_video"
    assert client.get(f"{API}/video-uploads/{upload_id}").status_code == 404
    assert stored_files(album) == []
    assert not list(get_settings().upload_dir.iterdir())


def test_unsupported_codec_extension_and_size(video_client, clips):
    client = video_client
    album = make_album(client)
    _, done = send(client, album, "old.mp4", clips["mpeg4"])
    assert done.status_code == 422 and done.json()["error"]["code"] == "video_codec"
    assert start(client, album, "a.avi", 10).json()["error"]["code"] == "invalid_video_type"
    big = start(client, album, "a.mp4", 2 * 1024**3 + 1)
    assert big.status_code == 413 and big.json()["error"]["message"] == "超過單支上限 2 GB"
    assert start(client, album, "a.mp4", 0).status_code == 422
    assert start(client, "missing", "a.mp4", 10).status_code == 404
    assert client.get(f"{API}/video-uploads/..%2f..%2fx").status_code == 404


def test_cannot_write_past_declared_size_and_cancel(video_client):
    client = video_client
    upload_id = start(client, make_album(client), "a.mp4", 10).json()["upload_id"]
    assert put(client, upload_id, 0, bytes(11)).status_code == 413
    assert client.delete(f"{API}/video-uploads/{upload_id}").status_code == 204
    assert put(client, upload_id, 0, bytes(1)).status_code == 404
    assert not list(get_settings().upload_dir.iterdir())


def test_quota_and_concurrent_upload_limits(monkeypatch, roomy, client):
    monkeypatch.setenv("FLOWFOLIO_VIDEO_QUOTA_BYTES", str(5 * 1024**2))
    get_settings.cache_clear()
    album = make_album(client)
    assert start(client, album, "a.mp4", 4 * 1024**2).status_code == 201
    over = start(client, album, "b.mp4", 2 * 1024**2)
    assert over.status_code == 507
    assert over.json()["error"]["message"] == "硬碟空間不足，目前最多還能傳 1 MB 的影片"
    for index in range(3):
        assert start(client, album, f"{index}.mp4", 1).status_code == 201
    busy = start(client, album, "e.mp4", 1)
    assert busy.status_code == 429


def test_disconnect_keeps_partial_bytes_for_resume(video_client):
    client = video_client
    upload_id = start(client, make_album(client), "a.mp4", 10).json()["upload_id"]

    async def broken():
        yield b"12345"
        raise ClientDisconnect

    result = asyncio.run(append_chunk(get_settings(), upload_id, 0, broken()))
    assert result == {"received": 5}
    assert put(client, upload_id, 5, b"67890").json() == {"received": 10}


def test_stale_sessions_are_removed(video_client):
    client = video_client
    upload_id = start(client, make_album(client), "a.mp4", 10).json()["upload_id"]
    old = time.time() - 25 * 3600
    for path in get_settings().upload_dir.iterdir():
        os.utime(path, (old, old))
    cleanup_stale(get_settings())
    assert client.get(f"{API}/video-uploads/{upload_id}").status_code == 404


def test_deleting_removes_video_poster_and_thumbnails(video_client, clips):
    client = video_client
    album = make_album(client)
    video = send(client, album, "a.mp4", clips["mp4"])[1].json()["added"][0]
    send(client, album, "b.mov", clips["mov"])
    client.post(f"{API}/photos/delete", json={"ids": [video["id"]]})
    assert len(stored_files(album)) == 2
    assert not list(get_settings().thumbnail_dir.glob(f"{video['id']}_*"))
    assert remove_album(client, album).status_code == 204
    assert stored_files(album) == []
    assert not list(get_settings().thumbnail_dir.iterdir())


def test_backup_leaves_videos_out_and_lists_them(video_client, clips):
    client = video_client
    album = make_album(client)
    send(client, album, "a.mp4", clips["mp4"])
    video = next(name for name in stored_files(album) if name.endswith(".mp4"))
    poster = video.replace(".mp4", ".poster.jpg")
    body = client.post("/api/v1/maintenance/backup").json()
    with zipfile.ZipFile(get_settings().backup_dir / body["archive_name"]) as archive:
        names = set(archive.namelist())
        manifest = json.loads(archive.read("manifest.json"))
    folder = f"media/gallery/{album}"
    assert f"{folder}/{poster}" in names and f"{folder}/{video}" not in names
    assert manifest["excluded_videos"] == [{"path": f"{folder}/{video}", "size": len(clips["mp4"])}]
    assert manifest["missing_files"] == []
    assert body["excluded_videos"] == manifest["excluded_videos"]


def test_chunk_may_be_larger_than_the_json_limit(video_client):
    # 一般請求上限 2 MB；影片每段是 8 MB，要能通過，但仍不能超過宣告的大小。
    client = video_client
    size = 8 * 1024 * 1024
    upload_id = start(client, make_album(client), "a.mp4", size).json()["upload_id"]
    assert put(client, upload_id, 0, bytes(size)).json() == {"received": size}
    assert put(client, upload_id, size, b"x").status_code == 413


@pytest.mark.parametrize("interruption", ["cancelled", "album_deleted"])
def test_interrupted_while_checking_leaves_nothing(video_client, clips, monkeypatch, interruption):
    client = video_client
    album = make_album(client)
    data = clips["mp4"]
    upload_id = start(client, album, "a.mp4", len(data)).json()["upload_id"]
    put(client, upload_id, 0, data)
    real = video_uploads.extract_poster

    def interrupt(settings, source, destination, info):
        real(settings, source, destination, info)
        if interruption == "cancelled":
            assert client.delete(f"{API}/video-uploads/{upload_id}").status_code == 204
        else:
            assert remove_album(client, album).status_code == 204

    monkeypatch.setattr(video_uploads, "extract_poster", interrupt)
    assert client.post(f"{API}/video-uploads/{upload_id}/complete").status_code == 404
    assert stored_files(album) == []
    monkeypatch.undo()
    assert not list(get_settings().upload_dir.iterdir())


def test_cancel_is_refused_once_the_video_is_being_stored(video_client, clips, monkeypatch):
    # 已經開始存入才取消：不能回報取消成功，影片卻還是出現在相簿。
    client = video_client
    data = clips["mp4"]
    monkeypatch.setenv("FLOWFOLIO_VIDEO_QUOTA_BYTES", str(len(data) * 3 // 2))
    get_settings.cache_clear()
    album = make_album(client)
    upload_id = start(client, album, "a.mp4", len(data)).json()["upload_id"]
    put(client, upload_id, 0, data)
    url = f"{API}/video-uploads/{upload_id}"
    real = video_uploads.commit_new_photos
    seen = []

    def commit(*args):
        seen.append(client.delete(url).json()["error"]["code"])
        seen.append(client.get(url).json()["received"])
        # 還沒寫進資料庫的這一支也要算進總量。
        seen.append(start(client, album, "b.mp4", len(data)).status_code)
        return real(*args)

    monkeypatch.setattr(video_uploads, "commit_new_photos", commit)
    assert client.post(f"{url}/complete").status_code == 201
    assert seen == ["upload_finishing", len(data), 507]
    assert client.delete(url).status_code == 409
    assert client.get(f"{API}/albums/{album}/photos").json()["total"] == 1


@pytest.mark.parametrize("committed", [False, True])
def test_restart_while_storing_is_recovered(video_client, clips, monkeypatch, committed):
    client = video_client
    album = make_album(client)
    data = clips["mp4"]
    upload_id = start(client, album, "a.mp4", len(data)).json()["upload_id"]
    put(client, upload_id, 0, data)
    url = f"{API}/video-uploads/{upload_id}"
    real = video_uploads.commit_new_photos

    class PowerLoss(BaseException):
        pass

    def crash(*args):
        if committed:
            real(*args)
        raise PowerLoss

    monkeypatch.setattr(video_uploads, "commit_new_photos", crash)
    with Session(get_engine()) as db, pytest.raises(PowerLoss):
        video_uploads.complete_upload(db, get_settings(), upload_id)
    monkeypatch.undo()
    with Session(get_engine()) as db:
        video_uploads.recover_interrupted(db, get_settings())
    assert len(stored_files(album)) == (2 if committed else 0)
    assert client.get(url).json()["received"] == len(data)
    assert client.post(f"{url}/complete").status_code == 201
    assert client.get(f"{API}/albums/{album}/photos").json()["total"] == 1
    assert len(stored_files(album)) == 2


def test_upload_stops_when_the_disk_fills_up_meanwhile(video_client, monkeypatch):
    client = video_client
    upload_id = start(client, make_album(client), "a.mp4", 1000).json()["upload_id"]
    assert put(client, upload_id, 0, bytes(100)).status_code == 200
    monkeypatch.setenv("FLOWFOLIO_VIDEO_MIN_FREE_BYTES", str(10**18))
    get_settings.cache_clear()
    full = put(client, upload_id, 100, bytes(100))
    assert full.status_code == 507 and full.json()["error"]["code"] == "video_space"


def test_resuming_after_a_long_pause_checks_the_quota_again(video_client, monkeypatch):
    client = video_client
    monkeypatch.setenv("FLOWFOLIO_VIDEO_QUOTA_BYTES", "1500")
    get_settings.cache_clear()
    album = make_album(client)
    paused = start(client, album, "a.mp4", 1000).json()["upload_id"]
    put(client, paused, 0, bytes(100))
    idle = time.time() - video_uploads.ACTIVE_SECONDS - 5
    os.utime(get_settings().upload_dir / f"{paused}.part", (idle, idle))
    other = start(client, album, "b.mp4", 1000).json()["upload_id"]
    assert put(client, paused, 100, bytes(100)).status_code == 507
    assert client.delete(f"{API}/video-uploads/{other}").status_code == 204
    assert put(client, paused, 100, bytes(100)).json() == {"received": 200}


def test_missing_ffmpeg_disables_video_upload(monkeypatch, tmp_path, roomy, client):
    monkeypatch.setenv("FLOWFOLIO_FFMPEG_PATH", str(tmp_path))
    get_settings.cache_clear()
    assert client.get(f"{API}/video-upload").json()["available"] is False
    response = start(client, make_album(client), "a.mp4", 10)
    assert response.status_code == 503


@pytest.mark.parametrize(
    ("base_url", "peer", "headers", "status"),
    [
        # 本機直接連線
        ("http://127.0.0.1:8099", "127.0.0.1", {}, 201),
        # Tailscale Serve：帶使用者標頭
        (
            "https://host.example",
            "127.0.0.1",
            {"Tailscale-User-Login": "me", "X-Forwarded-For": "100.64.0.2"},
            201,
        ),
        # Funnel（公開網路）：有轉送標頭、沒有使用者標頭
        ("https://host.example", "127.0.0.1", {"X-Forwarded-For": "203.0.113.9"}, 403),
        ("http://127.0.0.1:8099", "127.0.0.1", {"X-Forwarded-For": "203.0.113.9"}, 403),
        ("https://host.example", "127.0.0.1", {}, 403),
        # 區網直接連線、偽造主機名稱
        ("http://localhost:8099", "192.168.1.20", {}, 403),
    ],
)
def test_video_upload_is_limited_to_tailscale_and_local(
    monkeypatch, client, base_url, peer, headers, status
):
    monkeypatch.setenv("FLOWFOLIO_VIDEO_MIN_FREE_BYTES", "0")
    get_settings.cache_clear()
    remote = TestClient(client.app, base_url=base_url, client=(peer, 5000))
    album = make_album(remote)
    response = remote.post(
        f"{API}/albums/{album}/video-uploads",
        json={"filename": "a.mp4", "size": 10},
        headers=headers,
    )
    assert response.status_code == status, response.text
    allowed = remote.get(f"{API}/video-upload", headers=headers).json()["allowed"]
    assert allowed is (status == 201)
    if status == 403:
        assert (
            remote.put(
                f"{API}/video-uploads/{'0' * 32}?offset=0", content=b"x", headers=headers
            ).status_code
            == 403
        )


@pytest.mark.parametrize("failure", ["cannot_start", "died_silently"])
def test_broken_ffprobe_is_a_server_error_not_a_bad_video(monkeypatch, tmp_path, failure):
    def run(command):
        if failure == "cannot_start":
            raise OSError("cannot start")
        return subprocess.CompletedProcess(command, 0xC0000142, b"", b"")

    monkeypatch.setattr(video_tools, "_run", run)
    with pytest.raises(DomainError) as caught:
        video_tools.probe(get_settings(), tmp_path / "x.mp4")
    assert caught.value.status_code == 503


def test_unset_creation_time_is_ignored():
    # 1904 年在 Windows 上轉時區會出錯，不能因此拒收整支影片。
    assert video_tools._local_date("1904-01-01T00:00:00.000000Z", to_local=True) is None
    assert video_tools._local_date("2026-04-03T00:27:18.000000Z", to_local=True) is not None
