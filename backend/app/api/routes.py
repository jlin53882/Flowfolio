from __future__ import annotations

from datetime import date
from typing import Literal
from urllib.parse import quote as url_quote

from fastapi import APIRouter, Depends, File, Query, UploadFile
from fastapi.responses import JSONResponse, Response, StreamingResponse
from sqlalchemy.orm import Session

from ..core.config import get_settings
from ..core.errors import DomainError
from ..db.session import get_db, get_engine
from ..infrastructure.backup import backups_today, create_backup
from ..infrastructure.exports import quote_csv_bytes, quote_pdf_bytes, safe_filename
from ..schemas import (
    GoalCreate,
    GoalPatch,
    GoalProgressCreate,
    PortfolioCreate,
    PortfolioPatch,
    PracticeCreate,
    PracticePatch,
    QuoteCreate,
    QuotePatch,
    TodoCreate,
    TodoPatch,
    WorkCreate,
    WorkPatch,
)
from ..services import (
    _load_quote,
    add_media,
    analytics,
    create_goal,
    create_portfolio,
    create_practice,
    create_todo,
    create_work,
    dashboard,
    delete_goal,
    delete_portfolio,
    delete_practice,
    delete_quote,
    delete_todo,
    delete_work,
    duplicate_quote,
    get_goal,
    get_media,
    get_portfolio,
    get_work,
    goal_to_dict,
    iter_export_json,
    list_goals,
    list_portfolio,
    list_practice,
    list_quotes,
    list_todos,
    list_works,
    media_to_dict,
    page_goals,
    page_portfolio,
    page_todos,
    page_works,
    portfolio_to_dict,
    quote_to_dict,
    save_quote,
    update_goal,
    update_goal_progress,
    update_portfolio,
    update_practice,
    update_todo,
    update_work,
    work_to_dict,
)
from .image_response import image_response

router = APIRouter(prefix="/api/v1")
PAGE_LIMIT = Query(default=None, ge=1, le=10000)
PAGE_OFFSET = Query(default=0, ge=0, le=1_000_000_000)
WEB_BACKUPS_PER_DAY = 5


def attachment(filename: str) -> dict[str, str]:
    """下載用標頭；檔名可以是中文（HTTP 標頭只能放 ASCII，所以要編碼）。"""
    return {"Content-Disposition": f"attachment; filename*=UTF-8''{url_quote(filename)}"}


@router.get("/dashboard")
def read_dashboard(month: str, selected_date: date | None = None, db: Session = Depends(get_db)):
    try:
        return dashboard(db, month, selected_date or date.today())
    except ValueError as exc:
        raise DomainError("月份格式必須是 YYYY-MM", 422, "invalid_month") from exc


@router.get("/works")
def read_works(
    search: str | None = None,
    date_from: date | None = None,
    date_to: date | None = None,
    limit: int | None = PAGE_LIMIT,
    offset: int = PAGE_OFFSET,
    db: Session = Depends(get_db),
):
    # 內容已是 JSON 原生型別，直接回應可省下大量清單的逐欄轉換時間。
    # 帶 limit 時回傳一頁與合計；不帶則維持原本的完整陣列。
    if limit is None:
        return JSONResponse(list_works(db, search, date_from, date_to))
    return JSONResponse(page_works(db, limit, offset, search, date_from, date_to))


@router.post("/works", status_code=201)
def add_work(payload: WorkCreate, db: Session = Depends(get_db)):
    return create_work(db, payload)


@router.get("/works/{item_id}")
def read_work(item_id: str, db: Session = Depends(get_db)):
    return work_to_dict(get_work(db, item_id))


@router.patch("/works/{item_id}")
def edit_work(item_id: str, payload: WorkPatch, db: Session = Depends(get_db)):
    return update_work(db, item_id, payload)


@router.delete("/works/{item_id}", status_code=204)
def remove_work(item_id: str, db: Session = Depends(get_db)):
    delete_work(db, item_id)
    return Response(status_code=204)


@router.get("/todos")
def read_todos(
    on_date: date | None = None,
    limit: int | None = PAGE_LIMIT,
    offset: int = PAGE_OFFSET,
    db: Session = Depends(get_db),
):
    if limit is None:
        return JSONResponse(list_todos(db, on_date))
    return JSONResponse(page_todos(db, limit, offset, on_date))


@router.post("/todos", status_code=201)
def add_todo(payload: TodoCreate, db: Session = Depends(get_db)):
    return create_todo(db, payload)


@router.patch("/todos/{item_id}")
def edit_todo(item_id: str, payload: TodoPatch, db: Session = Depends(get_db)):
    return update_todo(db, item_id, payload)


@router.delete("/todos/{item_id}", status_code=204)
def remove_todo(item_id: str, db: Session = Depends(get_db)):
    delete_todo(db, item_id)
    return Response(status_code=204)


@router.get("/practice")
def read_practice(on_date: date | None = None, db: Session = Depends(get_db)):
    return list_practice(db, on_date)


@router.post("/practice", status_code=201)
def add_practice(payload: PracticeCreate, db: Session = Depends(get_db)):
    return create_practice(db, payload)


@router.patch("/practice/{item_id}")
def edit_practice(item_id: str, payload: PracticePatch, db: Session = Depends(get_db)):
    return update_practice(db, item_id, payload)


@router.delete("/practice/{item_id}", status_code=204)
def remove_practice(item_id: str, db: Session = Depends(get_db)):
    delete_practice(db, item_id)
    return Response(status_code=204)


@router.get("/goals")
def read_goals(
    status: str | None = None,
    limit: int | None = PAGE_LIMIT,
    offset: int = PAGE_OFFSET,
    db: Session = Depends(get_db),
):
    if limit is None:
        return JSONResponse(list_goals(db, status))
    return JSONResponse(page_goals(db, limit, offset, status))


@router.post("/goals", status_code=201)
def add_goal(payload: GoalCreate, db: Session = Depends(get_db)):
    return create_goal(db, payload)


@router.patch("/goals/{item_id}")
def edit_goal(item_id: str, payload: GoalPatch, db: Session = Depends(get_db)):
    return update_goal(db, item_id, payload)


@router.post("/goals/{item_id}/progress")
def add_goal_progress(item_id: str, payload: GoalProgressCreate, db: Session = Depends(get_db)):
    return update_goal_progress(db, item_id, payload)


@router.delete("/goals/{item_id}", status_code=204)
def remove_goal(item_id: str, db: Session = Depends(get_db)):
    delete_goal(db, item_id)
    return Response(status_code=204)


@router.get("/goals/{item_id}")
def read_goal(item_id: str, db: Session = Depends(get_db)):
    return goal_to_dict(get_goal(db, item_id))


@router.get("/quotes")
def read_quotes(db: Session = Depends(get_db)):
    return list_quotes(db)


@router.post("/quotes", status_code=201)
def add_quote(payload: QuoteCreate, db: Session = Depends(get_db)):
    return save_quote(db, payload)


@router.get("/quotes/{item_id}")
def read_quote(item_id: str, db: Session = Depends(get_db)):
    return quote_to_dict(_load_quote(db, item_id))


@router.patch("/quotes/{item_id}")
def edit_quote(item_id: str, payload: QuotePatch, db: Session = Depends(get_db)):
    return save_quote(db, payload, item_id)


@router.post("/quotes/{item_id}/duplicate", status_code=201)
def copy_quote(item_id: str, db: Session = Depends(get_db)):
    return duplicate_quote(db, item_id)


@router.get("/quotes/{item_id}/export.pdf")
def export_quote_pdf(item_id: str, db: Session = Depends(get_db)):
    quote = _load_quote(db, item_id)
    filename = f"{safe_filename(quote.quote_number)}.pdf"
    return Response(
        content=quote_pdf_bytes(quote, get_settings()),
        media_type="application/pdf",
        headers=attachment(filename),
    )


@router.get("/quotes/{item_id}/export.csv")
def export_quote_csv(item_id: str, db: Session = Depends(get_db)):
    quote = _load_quote(db, item_id)
    filename = f"{safe_filename(quote.quote_number)}.csv"
    return Response(
        content=quote_csv_bytes(quote),
        media_type="text/csv; charset=utf-8",
        headers=attachment(filename),
    )


@router.delete("/quotes/{item_id}", status_code=204)
def remove_quote(item_id: str, db: Session = Depends(get_db)):
    delete_quote(db, item_id)
    return Response(status_code=204)


@router.get("/portfolio")
def read_portfolio(
    search: str | None = None,
    limit: int | None = PAGE_LIMIT,
    offset: int = PAGE_OFFSET,
    db: Session = Depends(get_db),
):
    if limit is None:
        return JSONResponse(list_portfolio(db, search))
    return JSONResponse(page_portfolio(db, limit, offset, search))


@router.post("/portfolio", status_code=201)
def add_portfolio(payload: PortfolioCreate, db: Session = Depends(get_db)):
    return create_portfolio(db, payload)


@router.get("/portfolio/{item_id}")
def read_portfolio_item(item_id: str, db: Session = Depends(get_db)):
    return portfolio_to_dict(get_portfolio(db, item_id))


@router.patch("/portfolio/{item_id}")
def edit_portfolio(item_id: str, payload: PortfolioPatch, db: Session = Depends(get_db)):
    return update_portfolio(db, item_id, payload)


@router.post("/portfolio/{item_id}/media", status_code=201)
async def add_portfolio_media(
    item_id: str,
    files: list[UploadFile] = File(...),
    db: Session = Depends(get_db),
):
    settings = get_settings()
    added, skipped = await add_media(db, settings, item_id, files)
    return {"id": item_id, "added": [media_to_dict(media) for media in added], "skipped": skipped}


@router.delete("/portfolio/{item_id}", status_code=204)
def remove_portfolio(item_id: str, db: Session = Depends(get_db)):
    delete_portfolio(db, get_settings(), item_id)
    return Response(status_code=204)


@router.get("/media/{media_id}")
async def read_media(
    media_id: str,
    variant: Literal["thumb", "card", "view"] | None = None,
    db: Session = Depends(get_db),
):
    return await image_response(db, get_media, media_id, variant)


@router.get("/analytics/summary")
def read_analytics(months: int = 6, db: Session = Depends(get_db)):
    return analytics(db, months)


@router.get("/maintenance/export")
def export_all_data():
    # 串流回應送出時依賴注入的連線可能已關閉，所以在產生器內自行開關。
    def content():
        with Session(get_engine()) as db:
            yield from iter_export_json(db)

    return StreamingResponse(
        content(),
        media_type="application/json; charset=utf-8",
        headers={"Content-Disposition": 'attachment; filename="flowfolio-export.json"'},
    )


@router.post("/maintenance/backup")
def backup_data():
    settings = get_settings()
    # 任何訪客都能按：限制每天次數，不會塞滿硬碟，也不會擠掉前幾天的備份。
    if backups_today(settings) >= WEB_BACKUPS_PER_DAY:
        raise DomainError(f"今天已經備份 {WEB_BACKUPS_PER_DAY} 次，請明天再試", 429, "backup_limit")
    result = create_backup(settings)
    missing = len(result["missing_files"])
    return {
        "archive_name": result["archive_name"],
        "created_at": result["created_at"],
        "file_count": result["file_count"],
        "database_sha256": result["database_sha256"],
        "missing_count": missing,
        "copy_failed": bool(result["copy_error"]),
    }
