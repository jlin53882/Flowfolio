"""守門檢查：把審查中反覆出現的問題變成自動檢查，新功能違反時直接失敗。

每條規則對應的教訓寫在 docs/review-lessons.md。檢查失敗時先照訊息修程式；
確定是例外時，才把它加進這裡的清單，並寫明理由。
"""

from __future__ import annotations

import ast
import os
import shutil
import zipfile
from datetime import date, time
from pathlib import Path

import pytest
from app.core.config import get_settings
from app.db import models
from app.db.base import Base
from app.db.session import get_engine
from sqlalchemy.orm import Session

APP = Path(__file__).resolve().parents[1] / "app"


# ───────────── 寫入與上傳入口 ─────────────
# 網站公開且沒有登入：每個會寫入的 API 都要先想過「誰能用、最多用掉多少資源」再登記。
JSON_BODY = "JSON，2 MB 上限（RequestGuard），欄位有上限"
NO_BODY = "只用網址參數"
IMAGES = "圖片上傳，必須經過 store_images 驗證"
VIDEO = "影片上傳，限 Tailscale／本機，配額與分段大小在 video_uploads"
WRITE_ROUTES = {
    "POST /api/v1/works": JSON_BODY,
    "PATCH /api/v1/works/{item_id}": JSON_BODY,
    "DELETE /api/v1/works/{item_id}": NO_BODY,
    "POST /api/v1/todos": JSON_BODY,
    "PATCH /api/v1/todos/{item_id}": JSON_BODY,
    "DELETE /api/v1/todos/{item_id}": NO_BODY,
    "POST /api/v1/practice": JSON_BODY,
    "PATCH /api/v1/practice/{item_id}": JSON_BODY,
    "DELETE /api/v1/practice/{item_id}": NO_BODY,
    "POST /api/v1/goals": JSON_BODY,
    "PATCH /api/v1/goals/{item_id}": JSON_BODY,
    "POST /api/v1/goals/{item_id}/progress": JSON_BODY,
    "DELETE /api/v1/goals/{item_id}": NO_BODY,
    "POST /api/v1/quotes": JSON_BODY,
    "PATCH /api/v1/quotes/{item_id}": JSON_BODY,
    "POST /api/v1/quotes/{item_id}/duplicate": NO_BODY,
    "DELETE /api/v1/quotes/{item_id}": NO_BODY,
    "POST /api/v1/portfolio": JSON_BODY,
    "PATCH /api/v1/portfolio/{item_id}": JSON_BODY,
    "DELETE /api/v1/portfolio/{item_id}": NO_BODY,
    "POST /api/v1/portfolio/{item_id}/media": IMAGES,
    "POST /api/v1/gallery/upload": IMAGES,
    "POST /api/v1/gallery/albums": JSON_BODY,
    "PATCH /api/v1/gallery/albums/{album_id}": JSON_BODY,
    "DELETE /api/v1/gallery/albums/{album_id}": "要帶使用者看過的內容版本",
    "POST /api/v1/gallery/albums/{album_id}/photos": IMAGES,
    "POST /api/v1/gallery/photos/delete": JSON_BODY,
    "POST /api/v1/gallery/albums/{album_id}/video-uploads": VIDEO,
    "PUT /api/v1/gallery/video-uploads/{upload_id}": VIDEO,
    "POST /api/v1/gallery/video-uploads/{upload_id}/complete": VIDEO,
    "DELETE /api/v1/gallery/video-uploads/{upload_id}": VIDEO,
    "POST /api/v1/maintenance/backup": "每天次數限制，同時只能一個",
}


def operations(client):
    spec = client.app.openapi()
    for path, methods in spec["paths"].items():
        for method, operation in methods.items():
            yield f"{method.upper()} {path}", operation, spec


def test_every_write_route_is_registered(client):
    actual = {name for name, _, _ in operations(client) if not name.startswith("GET ")}
    assert actual - set(WRITE_ROUTES) == set(), "新的寫入 API：確認大小與次數上限後登記"
    assert set(WRITE_ROUTES) - actual == set(), "清單裡有已經不存在的 API"


def test_multipart_routes_are_the_registered_image_uploads(client):
    multipart = {
        name
        for name, operation, _ in operations(client)
        if "multipart/form-data" in operation.get("requestBody", {}).get("content", {})
    }
    assert multipart == {name for name, kind in WRITE_ROUTES.items() if kind == IMAGES}


def test_every_image_upload_rejects_a_non_image_and_keeps_nothing(client):
    album = client.post("/api/v1/gallery/albums", json={"name": "守門"}).json()
    work = client.post("/api/v1/portfolio", json={"project": "守門"}).json()
    for name, kind in WRITE_ROUTES.items():
        if kind != IMAGES:
            continue
        path = name.split(" ", 1)[1].format(album_id=album["id"], item_id=work["id"])
        data = {"album": album["name"]} if path.endswith("/gallery/upload") else {}
        fake = ("files", ("x.jpg", b"not an image", "image/jpeg"))
        response = client.post(path, data=data, files=[fake])
        assert response.status_code == 422, f"{name} 接受了假圖片：{response.text}"
    media = get_settings().media_dir
    assert [p for p in media.rglob("*") if p.is_file()] == []


def test_video_upload_routes_check_who_is_asking():
    import inspect

    from app.api.gallery_routes import router

    for route in router.routes:
        if "video-uploads" in route.path:
            assert "require_allowed(" in inspect.getsource(route.endpoint), route.path


# ───────────── 輸入上限 ─────────────
# 沒有上限的欄位，一筆超大的值就可能讓清單讀不出來或塞滿資料庫。
UNBOUNDED_OK = {
    "POST /api/v1/gallery/albums/{album_id}/video-uploads body.size": "create_upload 依設定檢查",
    "PUT /api/v1/gallery/video-uploads/{upload_id} query.offset": "不可超過宣告的檔案大小",
    "GET /api/v1/analytics/summary query.months": "analytics() 夾在 1 到 24",
    "POST /api/v1/gallery/upload body.files": "每次張數在 add_photos 檢查",
    "POST /api/v1/gallery/albums/{album_id}/photos body.files": "每次張數在 add_photos 檢查",
    "POST /api/v1/portfolio/{item_id}/media body.files": "每次張數在 add_media 檢查",
}


def unbounded(schema, spec, where, outer=None, strings=True):
    """回傳沒有上限的欄位；也要求物件拒絕多餘欄位。"""
    if "$ref" in schema:
        schema = spec["components"]["schemas"][schema["$ref"].rsplit("/", 1)[1]]
    merged = {**(outer or {}), **schema}
    if "anyOf" in merged:
        rest = {key: value for key, value in merged.items() if key != "anyOf"}
        branches = merged["anyOf"]
        # Decimal 欄位會列成「有上限的數字」或「字串」兩種寫法，兩者套用同一個上限。
        if any(b.get("type") == "number" and "maximum" in b for b in branches):
            branches = [b for b in branches if b.get("type") != "string"]
        for branch in branches:
            yield from unbounded(branch, spec, where, rest, strings)
        return
    kind = merged.get("type")
    if kind == "string" and strings:
        limits = {"maxLength", "pattern", "format", "enum", "const", "contentMediaType"}
        if not limits & set(merged):
            yield where
    elif kind in ("integer", "number"):
        if not {"maximum", "exclusiveMaximum", "enum"} & set(merged):
            yield where
    elif kind == "array":
        if "maxItems" not in merged:
            yield where
        yield from unbounded(merged.get("items", {}), spec, where, strings=strings)
    elif kind == "object":
        if merged.get("additionalProperties") is not False and not where.startswith("form "):
            yield f"{where}（沒有拒絕多餘欄位）"
        for name, child in merged.get("properties", {}).items():
            yield from unbounded(child, spec, f"{where}.{name}", strings=strings)


def test_every_request_field_has_a_limit(client):
    found = set()
    for name, operation, spec in operations(client):
        for parameter in operation.get("parameters", []):
            if parameter["in"] != "query":
                continue
            where = f"query.{parameter['name']}"
            # 網址長度伺服器本來就有限制，查詢字串只要求數字有上限。
            for field in unbounded(parameter["schema"], spec, where, strings=False):
                found.add(f"{name} {field}")
        for media_type, content in operation.get("requestBody", {}).get("content", {}).items():
            root = "body" if media_type == "application/json" else "form body"
            for field in unbounded(content["schema"], spec, root):
                found.add(f"{name} {field.removeprefix('form ')}")
    assert found - set(UNBOUNDED_OK) == set(), "請在 schema 或 Query 加上限"


# ───────────── 只能在指定模組做的事 ─────────────
FILE_DELETE = {"files.py", "backup.py", "images.py", "video_uploads.py"}
FILE_WRITE = {"uploads.py", "backup.py", "files.py", "video_uploads.py", "legacy_import.py"}
RULES = {
    "read-all": (set(), "一次讀進整個檔案或請求；請分段讀"),
    "read-text": (
        {"files.py", "legacy_import.py", "video_uploads.py"},
        "read_text 只用在小型中繼資料",
    ),
    "open-image": ({"images.py", "uploads.py"}, "開圖要走共用的驗證與解碼名額"),
    "process": ({"video.py"}, "外部程式只能由 video.py 執行"),
    "shell": (set(), "不可經過 shell"),
    "delete": (FILE_DELETE, "刪檔要走 files.py 的待刪登記"),
    "write": (FILE_WRITE, "寫檔要走 uploads.py 的共用存檔（含磁碟空間檢查）"),
    "send-file": ({"image_response.py", "main.py"}, "回傳檔案要走 image_response"),
}


def dotted(node: ast.expr) -> str:
    if isinstance(node, ast.Attribute):
        return f"{dotted(node.value)}.{node.attr}"
    return node.id if isinstance(node, ast.Name) else ""


def rules_of(call: ast.Call):
    name = dotted(call.func)
    last = call.func.attr if isinstance(call.func, ast.Attribute) else name
    arguments = [a.value for a in call.args if isinstance(a, ast.Constant)]
    keywords = {k.arg: getattr(k.value, "value", None) for k in call.keywords}
    if (last == "read" and (not call.args or arguments == [-1])) or last in ("read_bytes", "body"):
        yield "read-all"
    if last == "read_text":
        yield "read-text"
    if name == "Image.open":
        yield "open-image"
    if name.startswith(("subprocess.", "os.system", "os.popen", "asyncio.create_subprocess")):
        yield "process"
    if keywords.get("shell"):
        yield "shell"
    if last in ("unlink", "rmdir", "rmtree") or name == "os.remove":
        yield "delete"
    if name == "open" or last == "open" and name != "Image.open":
        modes = [a for a in (*arguments, keywords.get("mode")) if isinstance(a, str)]
        if any(len(m) <= 3 and set(m) & set("wxa") for m in modes):
            yield "write"
    if name.startswith("shutil.copy") or name == "shutil.move" or last.startswith("write_"):
        if last != "write_text":
            yield "write"
    if last == "FileResponse":
        yield "send-file"


def violations(source: str, filename: str):
    for node in ast.walk(ast.parse(source)):
        if isinstance(node, ast.Call):
            for rule in rules_of(node):
                allowed, reason = RULES[rule]
                if filename not in allowed:
                    yield f"{filename}:{node.lineno} {rule}：{reason}"


def test_sensitive_operations_stay_in_their_modules():
    found = [
        problem
        for path in sorted(APP.rglob("*.py"))
        for problem in violations(path.read_text(encoding="utf-8"), path.name)
    ]
    assert found == []


@pytest.mark.parametrize(
    "line",
    [
        "data = upload.file.read()",
        "data = path.read_bytes()",
        "Image.open(path)",
        "subprocess.run(['x'])",
        "path.unlink()",
        "path.open('wb')",
        "shutil.copyfileobj(a, b)",
        "return FileResponse(path)",
    ],
)
def test_the_scanner_catches_each_kind_of_violation(line):
    assert list(violations(f"def f():\n    {line}\n", "new_module.py"))


# ───────────── 匯出與備份的完整性 ─────────────
# 每個資料表、每個欄位都要決定：匯出時叫什麼名字，或是為什麼不匯出。None 代表不匯出。
EXPORTED = {
    "work_records": ("works", {"record_month": "month", "record_day": "day", "work_type": "type",
                               "income_minor": "income"}),
    "todos": ("todos", {}),
    "practice_records": ("practice", {}),
    "goals": ("goals", {}),
    "goal_progress_logs": ("goals.progress_logs", {"goal_id": None}),
    "quotes": ("quotes", {"tax_rate_bps": "tax_rate_percent"}),
    "quote_items": ("quotes.items", {"quote_id": None, "quantity_milliunits": "quantity",
                                     "unit_price_minor": "unit_price"}),
    "portfolio_items": ("portfolio", {}),
    "portfolio_media": ("portfolio.media", {"portfolio_item_id": None, "storage_key": None}),
    "photo_albums": ("albums", {"updated_at": None}),
    "photos": ("albums.photos", {"storage_key": None, "poster_key": None}),
}
# 內部紀錄，不是使用者的資料；ZIP 備份含整個資料庫，仍會保存。
NOT_EXPORTED_TABLES = {"app_settings", "legacy_import_runs", "legacy_import_items"}


def seed(db: Session, media_dir: Path) -> None:
    """每種資料各一筆，含影片與三種圖片檔。"""
    day = date(2026, 1, 2)
    quote = models.Quote(quote_number="G-1", client_name="c", quote_date=day)
    quote.items = [models.QuoteItem(description="i")]
    goal = models.Goal(title="g", target_value=1)
    goal.progress_logs = [models.GoalProgressLog(record_date=day, current_value=0)]
    work = models.PortfolioItem(date=day, time=time(1), project="p")
    work.media = [
        models.PortfolioMedia(storage_key="p/a.jpg", original_name="a", mime_type="image/jpeg")
    ]
    album = models.PhotoAlbum(name="album")
    album.photos = [
        models.Photo(
            storage_key="g/v.mp4", poster_key="g/v.poster.jpg", original_name="v",
            mime_type="video/mp4", taken_date=day, kind="video", duration_ms=1, width=1,
            height=1, video_codec="h264",
        ),
        models.Photo(
            storage_key="g/b.jpg", original_name="b", mime_type="image/jpeg", taken_date=day
        ),
    ]
    db.add_all([
        quote, goal, work, album,
        models.WorkRecord(date=day, record_month="2026-01", name="w"),
        models.Todo(date=day, title="t"),
        models.PracticeRecord(date=day, piece="p"),
    ])
    db.commit()
    for key in ("p/a.jpg", "g/v.mp4", "g/v.poster.jpg", "g/b.jpg"):
        (media_dir / key).parent.mkdir(parents=True, exist_ok=True)
        (media_dir / key).write_bytes(key.encode())


def rows_at(export: dict, path: str) -> list[dict]:
    rows = [export]
    for part in path.split("."):
        rows = [child for row in rows for child in row[part]]
    return rows


def test_export_covers_every_table_and_column(client):
    with Session(get_engine()) as db:
        seed(db, get_settings().media_dir)
    export = client.get("/api/v1/maintenance/export").json()
    tables = Base.metadata.tables
    assert set(tables) == set(EXPORTED) | NOT_EXPORTED_TABLES, "新資料表：決定要不要匯出"
    missing = []
    for table, (path, names) in EXPORTED.items():
        keys = {key for row in rows_at(export, path) for key in row}
        for column in tables[table].columns.keys():
            name = names.get(column, column)
            if name is not None and name not in keys:
                missing.append(f"{table}.{column}")
    assert missing == [], "新欄位沒有匯出：加進匯出內容，或在 EXPORTED 標成 None"


def test_backup_contains_every_stored_file_except_video_originals(client):
    columns = {
        f"{table.name}.{column.name}"
        for table in Base.metadata.tables.values()
        for column in table.columns
        if column.name.endswith("_key")
    }
    assert columns == {"photos.storage_key", "photos.poster_key", "portfolio_media.storage_key"}, (
        "新的檔案欄位：要納入備份（_media_rows）、啟動時的清理（main.lifespan）與這個測試"
    )
    settings = get_settings()
    with Session(get_engine()) as db:
        seed(db, settings.media_dir)
    name = client.post("/api/v1/maintenance/backup").json()["archive_name"]
    with zipfile.ZipFile(settings.backup_dir / name) as archive:
        stored = {entry for entry in archive.namelist() if entry.startswith("media/")}
    assert stored == {"media/p/a.jpg", "media/g/b.jpg", "media/g/v.poster.jpg"}


# ───────────── CI 不可以默默跳過 ─────────────
def test_ci_has_ffmpeg_so_video_tests_are_not_skipped():
    if not os.environ.get("CI"):
        pytest.skip("只在 CI 檢查")
    assert shutil.which("ffmpeg") and shutil.which("ffprobe"), "CI 要安裝 ffmpeg"


# ───────────── 圖片格式與解碼保護 ─────────────
# HEIC 上線時的教訓：前後端各維護一份格式清單會漂移；全域註冊 HEIF 解碼器會讓
# Image.open 的格式白名單失效；用固定像素上限擋圖會誤殺正常照片（改用記憶體預算）。
def test_frontend_and_backend_accept_the_same_image_formats():
    import re

    from app.infrastructure.uploads import ALLOWED_TYPES, IMAGE_SUFFIXES

    source = (APP.parents[1] / "frontend" / "src" / "uploads.js").read_text(encoding="utf-8")

    def listed(name: str) -> set[str]:
        body = re.search(rf"{name} = \[(.*?)\];", source, re.S).group(1)
        return set(re.findall(r'"([^"]+)"', body))

    assert listed("PHOTO_TYPES") == set(ALLOWED_TYPES), "前端 PHOTO_TYPES 與後端不一致"
    assert listed("PHOTO_EXTENSIONS") == set(IMAGE_SUFFIXES), "前端 PHOTO_EXTENSIONS 與後端不一致"


def test_app_code_keeps_image_decoding_explicit():
    offenders = []
    for path in APP.rglob("*.py"):
        text = path.read_text(encoding="utf-8")
        if "register_heif_opener" in text:
            offenders.append(f"{path.name}: 不可全域註冊 HEIF，請用 heif.open_primary")
        if "MAX_IMAGE_PIXELS" in text and "MAX_IMAGE_PIXELS = None" not in text:
            offenders.append(f"{path.name}: 不可設固定像素上限，請用 memory.ensure_fits")
    assert not offenders, "\n".join(offenders)
