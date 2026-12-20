from __future__ import annotations

import io

import pytest
from app.core.config import get_settings
from PIL import Image


def test_work_todo_practice_and_dashboard(client):
    work = client.post(
        "/api/v1/works",
        json={
            "date": "2026-11-02",
            "name": "網站整理",
            "type": "設計",
            "income": "12000",
            "hours": "2.5",
        },
    )
    assert work.status_code == 201
    practice = client.post(
        "/api/v1/practice",
        json={
            "date": "2026-11-02",
            "piece": "Nocturne",
            "duration_seconds": 1800,
            "notes": "慢速練習",
        },
    )
    assert practice.status_code == 201
    todo = client.post(
        "/api/v1/todos",
        json={"date": "2026-11-02", "title": "寄出檔案", "time": "14:30", "location": "家"},
    )
    assert todo.status_code == 201
    goal = client.post(
        "/api/v1/goals",
        json={
            "title": "完成閱讀計畫",
            "category": "學習",
            "target_value": "10",
            "current_value": "3",
            "unit": "本",
            "due_date": "2026-11-02",
        },
    )
    assert goal.status_code == 201
    dashboard = client.get("/api/v1/dashboard?month=2026-11&selected_date=2026-11-02")
    assert dashboard.status_code == 200
    body = dashboard.json()
    assert body["income"] == "12000"
    assert body["work_minutes"] == 150
    assert body["practice_seconds"] == 1800
    assert body["completion_rate"] == 25
    goal_items = [item for item in body["daily"] if item["kind"] == "goal"]
    assert len(goal_items) == 1
    assert goal_items[0]["title"] == "完成閱讀計畫"
    assert goal_items[0]["current_value"] == "3"


def test_work_can_be_recorded_for_an_entire_month(client):
    response = client.post(
        "/api/v1/works",
        json={
            "month": "2026-11",
            "day": 0,
            "name": "整月志工服務",
            "type": "志工",
        },
    )
    assert response.status_code == 201
    body = response.json()
    assert body["month"] == "2026-11"
    assert body["day"] == 0
    assert body["date"] == "2026-11-01"
    assert body["income"] == "0"
    assert body["hours"] == "0"


def test_quote_unique_number_duplicate_and_exports(client):
    payload = {
        "quote_number": "Q-TEST-001",
        "client_name": "測試客戶",
        "quote_date": "2026-11-02",
        "tax_rate_percent": "5",
        "deposit_percent": 30,
        "items": [{"description": "網站規劃", "quantity": "1", "unit_price": "10000"}],
    }
    created = client.post("/api/v1/quotes", json=payload)
    assert created.status_code == 201
    quote_id = created.json()["id"]
    conflict = client.post("/api/v1/quotes", json=payload)
    assert conflict.status_code == 409
    assert created.json()["totals"]["total"] == "10500"
    duplicate = client.post(f"/api/v1/quotes/{quote_id}/duplicate")
    assert duplicate.status_code == 201
    assert duplicate.json()["quote_number"] != "Q-TEST-001"
    pdf = client.get(f"/api/v1/quotes/{quote_id}/export.pdf")
    csv = client.get(f"/api/v1/quotes/{quote_id}/export.csv")
    assert pdf.status_code == 200 and pdf.headers["content-type"].startswith("application/pdf")
    assert csv.status_code == 200 and "attachment" in csv.headers["content-disposition"]


def test_goal_progress_can_be_manually_updated_and_completed(client):
    created = client.post(
        "/api/v1/goals",
        json={
            "title": "完成閱讀計畫",
            "category": "學習",
            "description": "每週讀完一本書",
            "target_value": "10",
            "current_value": "2.5",
            "unit": "本",
            "due_date": "2026-12-31",
        },
    )
    assert created.status_code == 201
    assert created.json()["status"] == "active"
    assert created.json()["progress_percent"] == 25
    goal_id = created.json()["id"]

    simple = client.post(
        "/api/v1/goals",
        json={"title": "整理生活清單", "category": "生活", "due_date": "2026-12-01"},
    )
    assert simple.status_code == 201
    assert simple.json()["current_value"] == "0"
    assert simple.json()["target_value"] == "1"
    assert simple.json()["unit"] == "項"

    progressed = client.post(
        f"/api/v1/goals/{goal_id}/progress",
        json={"current_value": "10", "record_date": "2026-11-03", "note": "完成最後一本"},
    )
    assert progressed.status_code == 200
    assert progressed.json()["status"] == "completed"
    assert progressed.json()["progress_percent"] == 100
    assert progressed.json()["completed_at"]
    assert progressed.json()["progress_logs"][0]["note"] == "完成最後一本"

    completed = client.get("/api/v1/goals?status=completed")
    assert completed.status_code == 200
    assert [item["id"] for item in completed.json()] == [goal_id]


def test_portfolio_upload_is_id_based_and_validated(client):
    created = client.post(
        "/api/v1/portfolio",
        json={"date": "2026-11-02", "project": "封面設計", "category": "設計", "content": "測試"},
    )
    assert created.status_code == 201
    item_id = created.json()["id"]
    image = Image.new("RGB", (12, 12), "#0f766e")
    stream = io.BytesIO()
    image.save(stream, format="PNG")
    uploaded = client.post(
        f"/api/v1/portfolio/{item_id}/media",
        files={"files": ("cover.png", stream.getvalue(), "image/png")},
    )
    assert uploaded.status_code == 201
    media_url = uploaded.json()["added"][0]["url"]
    media = client.get(media_url)
    assert media.status_code == 200
    assert media.headers["content-type"] == "image/png"
    assert "immutable" in media.headers["cache-control"]

    item = uploaded.json()["added"][0]
    for name in ("thumb", "card", "view"):
        variant = client.get(item[f"{name}_url"])
        assert variant.status_code == 200
        assert variant.headers["content-type"] == "image/webp"
    thumbnails = get_settings().thumbnail_dir
    assert len(list(thumbnails.glob(f"{item['id']}_*.webp"))) == 3
    assert client.delete(f"/api/v1/portfolio/{item_id}").status_code == 204
    assert not list(thumbnails.glob(f"{item['id']}_*.webp"))


def test_media_variants_are_downscaled_and_fall_back_to_original(client):
    item_id = client.post(
        "/api/v1/portfolio", json={"date": "2026-11-02", "project": "大圖"}
    ).json()["id"]
    stream = io.BytesIO()
    Image.new("RGB", (4000, 3000), "#0f766e").save(stream, format="JPEG")
    media = client.post(
        f"/api/v1/portfolio/{item_id}/media",
        files={"files": ("big.jpg", stream.getvalue(), "image/jpeg")},
    ).json()["added"][0]
    sizes = {"thumb": (160, 120), "card": (800, 600), "view": (1600, 1200)}
    for name, size in sizes.items():
        with Image.open(io.BytesIO(client.get(media[f"{name}_url"]).content)) as image:
            assert image.size == size
    assert client.get(media["url"]).content == stream.getvalue()

    settings = get_settings()
    for path in settings.thumbnail_dir.iterdir():
        path.unlink()
    next(settings.media_dir.rglob("*.jpg")).write_bytes(b"broken")
    fallback = client.get(media["thumb_url"])
    assert fallback.status_code == 200
    assert fallback.content == b"broken"


def test_large_json_is_compressed(client):
    for index in range(20):
        client.post("/api/v1/todos", json={"date": "2026-11-02", "title": f"壓縮 {index}"})
    response = client.get("/api/v1/todos", headers={"Accept-Encoding": "gzip"})
    assert response.headers["content-encoding"] == "gzip"
    assert len(response.json()) == 20


def test_dashboard_shows_whole_month_work_on_any_day_of_that_month(client):
    client.post(
        "/api/v1/works",
        json={
            "month": "2025-07",
            "day": 0,
            "name": "整月後台工作",
            "type": "工作",
            "income": "3000",
            "hours": "6",
        },
    )
    client.post(
        "/api/v1/works",
        json={"month": "2025-07", "day": 1, "name": "七月一日單日工作", "type": "工作"},
    )

    mid_month = client.get("/api/v1/dashboard?month=2025-07&selected_date=2025-07-14").json()
    names = [item["name"] for item in mid_month["daily"] if item["kind"] == "work"]
    assert names == ["整月後台工作"]
    assert mid_month["income"] == "3000"
    assert mid_month["work_minutes"] == 360

    first_day = client.get("/api/v1/dashboard?month=2025-07&selected_date=2025-07-01").json()
    first_names = {item["name"] for item in first_day["daily"] if item["kind"] == "work"}
    assert first_names == {"整月後台工作", "七月一日單日工作"}

    other_month = client.get("/api/v1/dashboard?month=2025-08&selected_date=2025-08-14").json()
    assert [item for item in other_month["daily"] if item["kind"] == "work"] == []
    recent_whole_month = next(
        item for item in other_month["recent"] if item["title"] == "整月後台工作"
    )
    assert recent_whole_month["day"] == 0
    assert recent_whole_month["month"] == "2025-07"


def test_works_can_be_filtered_by_month_range(client):
    client.post(
        "/api/v1/works", json={"month": "2025-05", "day": 0, "name": "五月整月", "type": "工作"}
    )
    client.post(
        "/api/v1/works", json={"month": "2025-07", "day": 20, "name": "七月單日", "type": "工作"}
    )
    client.post(
        "/api/v1/works", json={"month": "2025-09", "day": 3, "name": "九月單日", "type": "工作"}
    )
    items = client.get("/api/v1/works?date_from=2025-05-01&date_to=2025-07-31").json()
    assert [item["name"] for item in items] == ["七月單日", "五月整月"]


def test_portfolio_media_keeps_upload_order(client):
    item_id = client.post(
        "/api/v1/portfolio", json={"date": "2026-11-02", "project": "排序"}
    ).json()["id"]

    def upload(*names):
        # 內容要不同，否則會被當成重複圖片。
        files = [("files", (name, _png(name), "image/png")) for name in names]
        client.post(f"/api/v1/portfolio/{item_id}/media", files=files)

    upload("c.png", "a.png")
    upload("b.png", "d.png")
    media = client.get(f"/api/v1/portfolio/{item_id}").json()["media"]
    assert [(row["original_name"], row["position"]) for row in media] == [
        ("c.png", 0),
        ("a.png", 1),
        ("b.png", 2),
        ("d.png", 3),
    ]


def test_goal_list_returns_latest_five_progress_logs_per_goal(client):
    ids = [
        client.post("/api/v1/goals", json={"title": name, "target_value": "100"}).json()["id"]
        for name in ("甲", "乙")
    ]
    for value in range(1, 8):
        for goal_id in ids:
            client.post(
                f"/api/v1/goals/{goal_id}/progress",
                json={"current_value": str(value), "record_date": "2026-11-02"},
            )
    listed = client.get("/api/v1/goals").json()
    assert len(listed) == 2
    for goal in listed:
        values = [log["current_value"] for log in goal["progress_logs"]]
        assert values == ["7", "6", "5", "4", "3"]
        assert goal == client.get(f"/api/v1/goals/{goal['id']}").json()


def test_work_pages_cover_the_full_list_with_totals(client):
    for index in range(7):
        client.post(
            "/api/v1/works",
            json={
                "month": "2026-10",
                "day": index % 3,
                "name": f"分頁 {index}",
                "type": "工作",
                "income": "100",
                "hours": "0.5",
            },
        )
    full = client.get("/api/v1/works").json()
    paged = []
    for offset in (0, 3, 6):
        page = client.get(f"/api/v1/works?limit=3&offset={offset}").json()
        assert (page["total"], page["income"], page["work_minutes"]) == (7, "700", 210)
        paged.extend(page["items"])
    assert paged == full
    searched = client.get("/api/v1/works?limit=3&search=分頁 1").json()
    assert (searched["total"], searched["income"]) == (1, "100")
    empty = client.get("/api/v1/works?limit=3&search=沒有").json()
    assert empty == {"items": [], "total": 0, "income": "0", "work_minutes": 0}
    assert client.get("/api/v1/works?limit=0").status_code == 422


def test_other_lists_support_pages(client):
    for index in range(3):
        client.post("/api/v1/todos", json={"date": "2026-11-02", "title": f"t{index}"})
        client.post("/api/v1/goals", json={"title": f"g{index}"})
        client.post("/api/v1/portfolio", json={"date": "2026-11-02", "project": f"p{index}"})
    for path in ("todos", "goals", "portfolio"):
        full = client.get(f"/api/v1/{path}").json()
        first = client.get(f"/api/v1/{path}?limit=2").json()
        rest = client.get(f"/api/v1/{path}?limit=2&offset=2").json()
        assert first["total"] == 3
        assert first["items"] + rest["items"] == full
    assert client.get("/api/v1/goals?limit=2&status=completed").json()["total"] == 0


def test_export_streams_the_same_structure(client):
    empty = client.get("/api/v1/maintenance/export").json()
    assert empty["works"] == [] and empty["version"] == 1
    client.post("/api/v1/todos", json={"date": "2026-11-02", "title": "匯出\n換行"})
    client.post("/api/v1/todos", json={"date": "2026-11-03", "title": "第二筆"})
    response = client.get("/api/v1/maintenance/export")
    assert "attachment" in response.headers["content-disposition"]
    exported = response.json()
    assert exported["todos"] == client.get("/api/v1/todos").json()
    assert list(exported) == [
        "version",
        "exported_at",
        "works",
        "todos",
        "practice",
        "goals",
        "quotes",
        "portfolio",
        "albums",
    ]


def _png(seed: str) -> bytes:
    """依名字產生內容不同的小圖；同名字得到完全相同的位元組。"""
    stream = io.BytesIO()
    color = tuple(sum(seed.encode()) * step % 256 for step in (1, 7, 13))
    Image.new("RGB", (12, 12), color).save(stream, format="PNG")
    return stream.getvalue()


def _work(client, name):
    return client.post("/api/v1/portfolio", json={"date": "2026-11-02", "project": name}).json()[
        "id"
    ]


def _add(client, item_id, *files):
    parts = [("files", (name, data, "image/png")) for name, data in files]
    return client.post(f"/api/v1/portfolio/{item_id}/media", files=parts)


def test_portfolio_identical_image_is_stored_once_per_work(client):
    """斷線重試不能變兩張；不同作品可以各存一份。"""
    first, other = _work(client, "甲"), _work(client, "乙")
    one = _add(client, first, ("a.png", _png("a"))).json()
    assert (len(one["added"]), one["skipped"]) == (1, 0)
    again = _add(
        client, first, ("again.png", _png("a")), ("b.png", _png("b")), ("b2.png", _png("b"))
    )
    assert again.status_code == 201
    assert again.json()["skipped"] == 2
    # 只回這次新增的；整件作品另外讀取。
    assert [row["original_name"] for row in again.json()["added"]] == ["b.png"]
    media = client.get(f"/api/v1/portfolio/{first}").json()["media"]
    assert [(row["original_name"], row["position"]) for row in media] == [
        ("a.png", 0),
        ("b.png", 1),
    ]
    assert len(list((get_settings().media_dir / first).iterdir())) == 2
    assert _add(client, other, ("a.png", _png("a"))).json()["skipped"] == 0


def test_portfolio_concurrent_uploads_dedupe_and_keep_positions_unique(client):
    from concurrent.futures import ThreadPoolExecutor

    item_id = _work(client, "併發")
    names = ["a", "a", "a", "b", "b", "c"]
    with ThreadPoolExecutor(6) as pool:
        responses = list(
            pool.map(lambda name: _add(client, item_id, (f"{name}.png", _png(name))), names)
        )
    assert [response.status_code for response in responses] == [201] * 6
    assert sum(response.json()["skipped"] for response in responses) == 3
    media = client.get("/api/v1/portfolio").json()[0]["media"]
    assert sorted(row["original_name"] for row in media) == ["a.png", "b.png", "c.png"]
    assert sorted(row["position"] for row in media) == [0, 1, 2]
    assert len(list((get_settings().media_dir / item_id).iterdir())) == 3


def test_portfolio_batch_with_bad_file_still_stores_nothing(client):
    item_id = _work(client, "整批")
    response = _add(client, item_id, ("ok.png", _png("ok")), ("bad.png", b"not an image"))
    assert response.status_code == 422
    assert client.get("/api/v1/portfolio").json()[0]["media"] == []
    assert not list((get_settings().media_dir / item_id).glob("*"))


def test_images_wider_than_8000px_are_accepted_and_pixels_are_not_capped(client, monkeypatch):
    stream = io.BytesIO()
    Image.new("L", (9000, 10)).save(stream, format="PNG")
    work = _work(client, "長圖")
    assert _add(client, work, ("wide.png", stream.getvalue())).status_code == 201
    album = client.post("/api/v1/gallery/albums", json={"name": "長圖"}).json()["id"]
    part = [("files", ("wide.png", stream.getvalue(), "image/png"))]
    assert client.post(f"/api/v1/gallery/albums/{album}/photos", files=part).status_code == 201

    # 沒有固定的像素上限：Pillow 的解壓縮炸彈保護也是關的。
    assert Image.MAX_IMAGE_PIXELS is None


def test_memory_budget_replaces_the_pixel_cap(client, monkeypatch):
    from app.infrastructure import memory

    album = client.post("/api/v1/gallery/albums", json={"name": "記憶體"}).json()["id"]
    webp = io.BytesIO()
    Image.new("RGB", (300, 300)).save(webp, format="WEBP")
    png = io.BytesIO()
    Image.new("RGB", (300, 300)).save(png, format="PNG")
    url = f"/api/v1/gallery/albums/{album}/photos"
    # 預算很小：WebP 要整張解碼，所以拒絕並說明原因；PNG 只逐段核對，不受影響。
    with monkeypatch.context() as patch:
        patch.setattr(memory, "budget_bytes", lambda: 100_000)
        refused = client.post(url, files=[("files", ("a.webp", webp.getvalue(), "image/webp"))])
        assert refused.status_code == 422
        assert refused.json()["error"]["code"] == "media_memory"
        assert "記憶體" in refused.json()["error"]["message"]
        as_png = [("files", ("a.png", png.getvalue(), "image/png"))]
        assert client.post(url, files=as_png).status_code == 201
    as_webp = [("files", ("a.webp", webp.getvalue(), "image/webp"))]
    assert client.post(url, files=as_webp).status_code == 201


def test_budget_of_zero_is_not_the_fallback(monkeypatch):
    from app.infrastructure import memory

    monkeypatch.setattr(memory, "available_bytes", lambda: 0)
    assert memory.budget_bytes() == 0
    monkeypatch.setattr(memory, "available_bytes", lambda: None)
    assert memory.budget_bytes() == memory.FALLBACK_BUDGET
    monkeypatch.setattr(memory, "available_bytes", lambda: 1000)
    assert memory.budget_bytes() == 500


@pytest.mark.parametrize("before_image_data", [True, False])
def test_png_keeps_its_exif_date_even_when_memory_is_short(client, monkeypatch, before_image_data):
    from app.infrastructure import memory

    exif = Image.Exif()
    exif.get_ifd(0x8769)[36867] = "2020:01:02 03:04:05"
    png = io.BytesIO()
    Image.new("RGB", (300, 300)).save(png, format="PNG", exif=exif.tobytes())
    data = png.getvalue()
    # Pillow 把 eXIf 放在影像資料之後（要解碼才讀得到）；很多相機／工具放在之前。兩種都要保住日期。
    if before_image_data:
        start = data.index(b"eXIf") - 4
        chunk = data[start : start + 12 + int.from_bytes(data[start : start + 4], "big")]
        data = data.replace(chunk, b"", 1)
        first = data.index(b"IDAT") - 4
        data = data[:first] + chunk + data[first:]
    album = client.post("/api/v1/gallery/albums", json={"name": "日期"}).json()["id"]
    monkeypatch.setattr(memory, "budget_bytes", lambda: 100_000)
    part = [("files", ("d.png", data, "image/png"))]
    added = client.post(f"/api/v1/gallery/albums/{album}/photos", files=part).json()["added"]
    assert added[0]["taken_date"] == "2020-01-02"


def test_wide_jpeg_thumbnail_is_not_decoded_when_memory_is_short(client, monkeypatch):
    from app.infrastructure import memory

    stream = io.BytesIO()
    Image.new("RGB", (6000, 2000), "#336699").save(stream, format="JPEG")
    album = client.post("/api/v1/gallery/albums", json={"name": "寬圖"}).json()["id"]
    part = [("files", ("w.jpg", stream.getvalue(), "image/jpeg"))]
    photo = client.post(f"/api/v1/gallery/albums/{album}/photos", files=part).json()["added"][0]
    assert client.get(photo["thumb_url"]).status_code == 200
    settings = get_settings()
    for path in settings.thumbnail_dir.iterdir():
        path.unlink()
    # draft 縮不了又寬又矮的圖；預算不夠時不解碼，改回原圖（JPEG 瀏覽器看得懂）。
    monkeypatch.setattr(memory, "budget_bytes", lambda: 20_000_000)
    fallback = client.get(photo["thumb_url"])
    assert fallback.status_code == 200
    assert fallback.content == stream.getvalue()
    assert not list(settings.thumbnail_dir.iterdir())


def test_webp_estimate_counts_the_compressed_file_too(client, monkeypatch):
    from app.infrastructure import memory

    data = io.BytesIO()
    Image.new("RGB", (32, 32)).save(data, format="WEBP", icc_profile=b"0" * 200_000)
    album = client.post("/api/v1/gallery/albums", json={"name": "壓縮檔"}).json()["id"]
    part = [("files", ("m.webp", data.getvalue(), "image/webp"))]
    url = f"/api/v1/gallery/albums/{album}/photos"
    with monkeypatch.context() as patch:
        patch.setattr(memory, "budget_bytes", lambda: 100_000)  # 32×32 本身只要 16 KB
        response = client.post(url, files=part)
        assert response.status_code == 422 and response.json()["error"]["code"] == "media_memory"
    assert client.post(url, files=part).status_code == 201  # 預算正常就收


def test_webp_with_unreadable_header_is_rejected_before_pillow_opens_it(client, monkeypatch):
    from app.infrastructure import memory

    broken = b"RIFF" + (100).to_bytes(4, "little") + b"WEBPVP8Z" + b"\0" * 100
    album = client.post("/api/v1/gallery/albums", json={"name": "壞檔頭"}).json()["id"]
    monkeypatch.setattr(memory, "budget_bytes", lambda: 0)
    part = [("files", ("b.webp", broken, "image/webp"))]
    response = client.post(f"/api/v1/gallery/albums/{album}/photos", files=part)
    assert response.status_code == 422 and response.json()["error"]["code"] == "invalid_media"


def test_webp_header_size_is_read_without_decoding():
    from app.infrastructure.memory import webp_pixels

    for kwargs in ({}, {"lossless": True}):
        data = io.BytesIO()
        Image.new("RGB", (321, 123)).save(data, format="WEBP", **kwargs)
        assert webp_pixels(data.getvalue()[:32]) == 321 * 123
    assert webp_pixels(b"not webp") is None


def test_rejected_image_logs_the_exception_and_header(client, caplog):
    album = client.post("/api/v1/gallery/albums", json={"name": "紀錄"}).json()["id"]
    url = f"/api/v1/gallery/albums/{album}/photos"
    with caplog.at_level("WARNING"):
        junk = ("x.jpg", b"\xff\xd8\xff\xe0junkjunkjunk", "image/jpeg")
        response = client.post(url, files=[("files", junk)])
    assert response.status_code == 422
    assert any("圖片驗證失敗" in r.message and "ff d8 ff e0" in r.message for r in caplog.records)


def test_only_one_very_large_image_is_decoded_at_a_time():
    from app.infrastructure import images

    def picture(format, size):
        data = io.BytesIO()
        Image.new("L", size).save(data, format)
        return data

    with images.decode_slot(picture("PNG", (100, 100))):
        assert not images._large_decode.locked()
    # 大圖，以及任何尺寸的 WebP（開檔就配置緩衝區），都要拿名額。
    for large in (picture("PNG", (8100, 8100)), picture("WEBP", (10, 10))):
        with images.decode_slot(large):
            assert images._large_decode.locked()
        assert not images._large_decode.locked()


def test_every_decode_of_a_very_large_upload_holds_the_slot(monkeypatch):
    from app.infrastructure import images, uploads
    from PIL import PngImagePlugin

    monkeypatch.setattr(images, "LARGE_PIXELS", 1)
    held = []
    real_load = PngImagePlugin.PngImageFile.load

    def load(self):
        held.append(images._large_decode.locked())
        return real_load(self)

    monkeypatch.setattr(PngImagePlugin.PngImageFile, "load", load)
    uploads.inspect_image(io.BytesIO(_png("large")))
    assert held and all(held)
    assert not images._large_decode.locked()
