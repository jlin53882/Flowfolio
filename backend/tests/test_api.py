from __future__ import annotations

import io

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
    media_url = uploaded.json()["media"][0]["url"]
    media = client.get(media_url)
    assert media.status_code == 200
    assert media.headers["content-type"] == "image/png"
    assert "immutable" in media.headers["cache-control"]

    item = uploaded.json()["media"][0]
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
    ).json()["media"][0]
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
    stream = io.BytesIO()
    Image.new("RGB", (12, 12), "#0f766e").save(stream, format="PNG")

    def upload(*names):
        files = [("files", (name, stream.getvalue(), "image/png")) for name in names]
        return client.post(f"/api/v1/portfolio/{item_id}/media", files=files).json()["media"]

    upload("c.png", "a.png")
    media = upload("b.png", "d.png")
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
