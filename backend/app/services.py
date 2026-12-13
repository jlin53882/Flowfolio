from __future__ import annotations

import json
import threading
from collections import defaultdict
from collections.abc import Iterator
from datetime import UTC, date, datetime, time
from decimal import ROUND_HALF_UP, Decimal
from pathlib import Path
from typing import Any

from fastapi import UploadFile
from fastapi.concurrency import run_in_threadpool
from sqlalchemy import Select, func, or_, select
from sqlalchemy.orm import Session, selectinload

from .core.config import Settings
from .core.errors import DomainError
from .db.models import (
    AppSetting,
    Goal,
    GoalProgressLog,
    PortfolioItem,
    PortfolioMedia,
    PracticeRecord,
    Quote,
    QuoteItem,
    Todo,
    WorkRecord,
)
from .domain.metrics import aggregate_months, completion_rate, month_start, next_month
from .domain.pricing import (
    QuoteLine,
    calculate_quote,
    money_to_minor,
    quantity_from_milliunits,
    quantity_to_milliunits,
)
from .gallery import export_albums
from .infrastructure.files import (
    discard_files,
    mark_for_deletion,
    purge_marked_files,
    split_identical,
)
from .infrastructure.images import request_variants
from .infrastructure.uploads import store_images
from .schemas import (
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


def money_str(value: int | Decimal) -> str:
    decimal_value = Decimal(value)
    return format(decimal_value.quantize(Decimal("1"), rounding=ROUND_HALF_UP), "f")


def decimal_str(value: Decimal) -> str:
    return format(value.normalize(), "f")


def parse_time(value: str | None) -> time | None:
    if not value:
        return None
    return datetime.strptime(value, "%H:%M").time()


def time_str(value: time | None) -> str | None:
    return value.strftime("%H:%M") if value else None


def _work_date_from_month(month: str, day: int | None) -> tuple[date, int]:
    """將年月與日期轉成可排序的日期；日為 0 時以該月 1 日作內部索引。"""
    try:
        month_date = datetime.strptime(month, "%Y-%m").date().replace(day=1)
        if not day:
            return month_date, 0
        return month_date.replace(day=day), day
    except ValueError as exc:
        raise DomainError("紀錄日期不正確", 422, "invalid_work_date") from exc


def work_to_dict(item: WorkRecord) -> dict[str, Any]:
    return {
        "id": item.id,
        "date": item.date.isoformat(),
        "month": item.record_month,
        "day": item.record_day,
        "name": item.name,
        "type": item.work_type,
        "income": money_str(item.income_minor),
        "hours": decimal_str(Decimal(item.work_minutes) / Decimal(60)),
        "work_minutes": item.work_minutes,
        "notes": item.notes,
        "completed": item.completed,
        "quote_id": item.quote_id,
        "created_at": item.created_at.isoformat(),
        "updated_at": item.updated_at.isoformat(),
    }


def todo_to_dict(item: Todo) -> dict[str, Any]:
    return {
        "id": item.id,
        "date": item.date.isoformat(),
        "time": time_str(item.time),
        "location": item.location,
        "title": item.title,
        "completed": item.completed,
        "created_at": item.created_at.isoformat(),
        "updated_at": item.updated_at.isoformat(),
    }


def practice_to_dict(item: PracticeRecord) -> dict[str, Any]:
    return {
        "id": item.id,
        "date": item.date.isoformat(),
        "piece": item.piece,
        "duration_seconds": item.duration_seconds,
        "duration_minutes": round(item.duration_seconds / 60, 1),
        "notes": item.notes,
        "completed": item.completed,
        "created_at": item.created_at.isoformat(),
        "updated_at": item.updated_at.isoformat(),
    }


def quote_totals(quote: Quote) -> dict[str, str]:
    lines = [
        QuoteLine(
            description=item.description,
            quantity=quantity_from_milliunits(item.quantity_milliunits),
            unit_price=Decimal(item.unit_price_minor),
        )
        for item in quote.items
    ]
    totals = calculate_quote(
        lines, Decimal(quote.tax_rate_bps) / Decimal(100), quote.deposit_percent
    )
    return {key: money_str(value) for key, value in totals.__dict__.items()}


def quote_to_dict(quote: Quote) -> dict[str, Any]:
    return {
        "id": quote.id,
        "quote_number": quote.quote_number,
        "client_name": quote.client_name,
        "quote_date": quote.quote_date.isoformat(),
        "status": quote.status,
        "tax_rate_percent": decimal_str(Decimal(quote.tax_rate_bps) / Decimal(100)),
        "deposit_percent": quote.deposit_percent,
        "notes": quote.notes,
        "items": [
            {
                "id": item.id,
                "description": item.description,
                "quantity": decimal_str(quantity_from_milliunits(item.quantity_milliunits)),
                "unit_price": money_str(item.unit_price_minor),
                "position": item.position,
            }
            for item in quote.items
        ],
        "totals": quote_totals(quote),
        "created_at": quote.created_at.isoformat(),
        "updated_at": quote.updated_at.isoformat(),
    }


def media_to_dict(item: PortfolioMedia) -> dict[str, Any]:
    return {
        "id": item.id,
        "original_name": item.original_name,
        "mime_type": item.mime_type,
        "size_bytes": item.size_bytes,
        "position": item.position,
        "missing": item.missing,
        "url": f"/api/v1/media/{item.id}",
        **{
            f"{name}_url": f"/api/v1/media/{item.id}?variant={name}"
            for name in ("thumb", "card", "view")
        },
    }


def portfolio_to_dict(item: PortfolioItem) -> dict[str, Any]:
    return {
        "id": item.id,
        "date": item.date.isoformat(),
        "time": time_str(item.time),
        "project": item.project,
        "category": item.category,
        "content": item.content,
        "media": [media_to_dict(media) for media in item.media],
        "created_at": item.created_at.isoformat(),
        "updated_at": item.updated_at.isoformat(),
    }


def _work_minutes(hours: Decimal) -> int:
    return int((hours * 60).quantize(Decimal("1"), rounding=ROUND_HALF_UP))


def list_works(
    db: Session,
    search: str | None = None,
    date_from: date | None = None,
    date_to: date | None = None,
) -> list[dict[str, Any]]:
    # 清單只讀欄位值，不建立 ORM 物件，大量資料時快得多。
    query = select(*WorkRecord.__table__.c).order_by(
        WorkRecord.date.desc(), WorkRecord.created_at.desc(), WorkRecord.id
    )
    query = _filter_works(query, search, date_from, date_to)
    return [work_to_dict(item) for item in db.execute(query).all()]


def _filter_works(
    query: Select, search: str | None, date_from: date | None, date_to: date | None
) -> Select:
    if search:
        pattern = f"%{search.strip()}%"
        query = query.where(
            or_(
                WorkRecord.name.ilike(pattern),
                WorkRecord.work_type.ilike(pattern),
                WorkRecord.notes.ilike(pattern),
            )
        )
    if date_from:
        query = query.where(WorkRecord.date >= date_from)
    if date_to:
        query = query.where(WorkRecord.date <= date_to)
    return query


def page_works(
    db: Session,
    limit: int,
    offset: int,
    search: str | None = None,
    date_from: date | None = None,
    date_to: date | None = None,
) -> dict[str, Any]:
    """一頁工作紀錄，附上整個篩選範圍（不只本頁）的筆數與合計。"""
    query = select(*WorkRecord.__table__.c).order_by(
        WorkRecord.date.desc(), WorkRecord.created_at.desc(), WorkRecord.id
    )
    query = _filter_works(query, search, date_from, date_to).limit(limit).offset(offset)
    totals = db.execute(
        _filter_works(
            select(
                func.count(WorkRecord.id),
                func.coalesce(func.sum(WorkRecord.income_minor), 0),
                func.coalesce(func.sum(WorkRecord.work_minutes), 0),
            ),
            search,
            date_from,
            date_to,
        )
    ).one()
    return {
        "items": [work_to_dict(item) for item in db.execute(query).all()],
        "total": totals[0],
        "income": money_str(totals[1]),
        "work_minutes": totals[2],
    }


def get_work(db: Session, item_id: str) -> WorkRecord:
    item = db.get(WorkRecord, item_id)
    if not item:
        raise DomainError("找不到工作紀錄", 404, "work_not_found")
    return item


def _require_quote(db: Session, quote_id: str | None) -> None:
    if quote_id is not None and not db.get(Quote, quote_id):
        raise DomainError("找不到報價單", 422, "quote_not_found")


def create_work(db: Session, payload: WorkCreate) -> dict[str, Any]:
    if payload.month:
        record_date, record_day = _work_date_from_month(payload.month, payload.day)
        record_month = payload.month
    else:
        record_date = payload.date
        record_month = record_date.strftime("%Y-%m")
        record_day = record_date.day
    _require_quote(db, payload.quote_id)
    item = WorkRecord(
        date=record_date,
        record_month=record_month,
        record_day=record_day,
        name=payload.name.strip(),
        work_type=payload.type.strip(),
        income_minor=money_to_minor(payload.income, "收入"),
        work_minutes=_work_minutes(payload.hours),
        notes=payload.notes.strip(),
        quote_id=payload.quote_id,
        completed=payload.completed,
    )
    db.add(item)
    db.commit()
    db.refresh(item)
    return work_to_dict(item)


def update_work(db: Session, item_id: str, payload: WorkPatch) -> dict[str, Any]:
    item = get_work(db, item_id)
    data = payload.model_dump(exclude_unset=True)
    if "month" in data and data["month"] is not None:
        item.date, item.record_day = _work_date_from_month(
            data["month"], data.get("day", item.record_day)
        )
        item.record_month = data["month"]
    elif "day" in data:
        item.date, item.record_day = _work_date_from_month(item.record_month, data["day"])
    elif "date" in data and data["date"] is not None:
        item.date = data["date"]
        item.record_month = item.date.strftime("%Y-%m")
        item.record_day = item.date.day
    if "name" in data and data["name"] is not None:
        item.name = data["name"].strip()
    if "type" in data and data["type"] is not None:
        item.work_type = data["type"].strip()
    if "income" in data and data["income"] is not None:
        item.income_minor = money_to_minor(data["income"], "收入")
    if "hours" in data and data["hours"] is not None:
        item.work_minutes = _work_minutes(data["hours"])
    if "notes" in data and data["notes"] is not None:
        item.notes = data["notes"].strip()
    if "quote_id" in data:
        _require_quote(db, data["quote_id"])
        item.quote_id = data["quote_id"]
    if "completed" in data and data["completed"] is not None:
        item.completed = data["completed"]
    db.commit()
    db.refresh(item)
    return work_to_dict(item)


def delete_work(db: Session, item_id: str) -> None:
    item = get_work(db, item_id)
    db.delete(item)
    db.commit()


def list_todos(db: Session, on_date: date | None = None) -> list[dict[str, Any]]:
    query = _todos_query(on_date)
    return [todo_to_dict(item) for item in db.execute(query).all()]


def _todos_query(on_date: date | None) -> Select:
    query = select(*Todo.__table__.c).order_by(
        Todo.date.desc(), Todo.time.asc(), Todo.created_at.desc(), Todo.id
    )
    if on_date:
        query = query.where(Todo.date == on_date)
    return query


def page_todos(db: Session, limit: int, offset: int, on_date: date | None = None) -> dict[str, Any]:
    count = select(func.count(Todo.id))
    if on_date:
        count = count.where(Todo.date == on_date)
    rows = db.execute(_todos_query(on_date).limit(limit).offset(offset)).all()
    return {"items": [todo_to_dict(item) for item in rows], "total": db.scalar(count)}


def get_todo(db: Session, item_id: str) -> Todo:
    item = db.get(Todo, item_id)
    if not item:
        raise DomainError("找不到待辦事項", 404, "todo_not_found")
    return item


def create_todo(db: Session, payload: TodoCreate) -> dict[str, Any]:
    item = Todo(
        date=payload.date,
        time=parse_time(payload.time),
        location=payload.location.strip(),
        title=payload.title.strip(),
        completed=payload.completed,
    )
    db.add(item)
    db.commit()
    db.refresh(item)
    return todo_to_dict(item)


def update_todo(db: Session, item_id: str, payload: TodoPatch) -> dict[str, Any]:
    item = get_todo(db, item_id)
    data = payload.model_dump(exclude_unset=True)
    if "date" in data and data["date"] is not None:
        item.date = data["date"]
    if "time" in data:
        item.time = parse_time(data["time"])
    if "location" in data and data["location"] is not None:
        item.location = data["location"].strip()
    if "title" in data and data["title"] is not None:
        item.title = data["title"].strip()
    if "completed" in data and data["completed"] is not None:
        item.completed = data["completed"]
    db.commit()
    db.refresh(item)
    return todo_to_dict(item)


def delete_todo(db: Session, item_id: str) -> None:
    item = get_todo(db, item_id)
    db.delete(item)
    db.commit()


def list_practice(db: Session, on_date: date | None = None) -> list[dict[str, Any]]:
    query = select(PracticeRecord).order_by(
        PracticeRecord.date.desc(), PracticeRecord.created_at.desc()
    )
    if on_date:
        query = query.where(PracticeRecord.date == on_date)
    return [practice_to_dict(item) for item in db.scalars(query).all()]


def get_practice(db: Session, item_id: str) -> PracticeRecord:
    item = db.get(PracticeRecord, item_id)
    if not item:
        raise DomainError("找不到練習紀錄", 404, "practice_not_found")
    return item


def create_practice(db: Session, payload: PracticeCreate) -> dict[str, Any]:
    item = PracticeRecord(
        date=payload.date,
        piece=payload.piece.strip(),
        duration_seconds=payload.duration_seconds,
        notes=payload.notes.strip(),
        completed=payload.completed,
    )
    db.add(item)
    db.commit()
    db.refresh(item)
    return practice_to_dict(item)


def update_practice(db: Session, item_id: str, payload: PracticePatch) -> dict[str, Any]:
    item = get_practice(db, item_id)
    data = payload.model_dump(exclude_unset=True)
    for field in ("date", "duration_seconds", "completed"):
        if field in data and data[field] is not None:
            setattr(item, field, data[field])
    if "piece" in data and data["piece"] is not None:
        item.piece = data["piece"].strip()
    if "notes" in data and data["notes"] is not None:
        item.notes = data["notes"].strip()
    db.commit()
    db.refresh(item)
    return practice_to_dict(item)


def delete_practice(db: Session, item_id: str) -> None:
    item = get_practice(db, item_id)
    db.delete(item)
    db.commit()


def _goal_progress_percent(current_value: Decimal, target_value: Decimal) -> int:
    percentage = (current_value / target_value * Decimal("100")).quantize(
        Decimal("1"), rounding=ROUND_HALF_UP
    )
    return max(0, min(100, int(percentage)))


def _refresh_goal_status(goal: Goal) -> None:
    if goal.current_value >= goal.target_value:
        goal.status = "completed"
        goal.completed_at = goal.completed_at or datetime.now(UTC).replace(tzinfo=None)
    else:
        goal.status = "active"
        goal.completed_at = None


RECENT_PROGRESS_LOGS = 5


def _recent_progress_logs(
    db: Session, goal_ids: Select | list[str]
) -> dict[str, list[GoalProgressLog]]:
    """一次取回每個目標最新幾筆進度；排序與 Goal.progress_logs 相同。"""
    ranked = (
        select(
            GoalProgressLog.id,
            func.row_number()
            .over(
                partition_by=GoalProgressLog.goal_id,
                order_by=(
                    GoalProgressLog.created_at.desc(),
                    GoalProgressLog.record_date.desc(),
                ),
            )
            .label("rank"),
        )
        .where(GoalProgressLog.goal_id.in_(goal_ids))
        .subquery()
    )
    query = (
        select(GoalProgressLog)
        .join(ranked, ranked.c.id == GoalProgressLog.id)
        .where(ranked.c.rank <= RECENT_PROGRESS_LOGS)
        .order_by(ranked.c.rank)
    )
    result: defaultdict[str, list[GoalProgressLog]] = defaultdict(list)
    for log in db.scalars(query):
        result[log.goal_id].append(log)
    return result


def goal_progress_to_dict(item: GoalProgressLog) -> dict[str, Any]:
    return {
        "id": item.id,
        "record_date": item.record_date.isoformat(),
        "current_value": decimal_str(item.current_value),
        "note": item.note,
        "created_at": item.created_at.isoformat(),
    }


def goal_to_dict(item: Goal, logs: list[GoalProgressLog] | None = None) -> dict[str, Any]:
    if logs is None:
        logs = item.progress_logs[:RECENT_PROGRESS_LOGS]
    return {
        "id": item.id,
        "title": item.title,
        "category": item.category,
        "description": item.description,
        "target_value": decimal_str(item.target_value),
        "current_value": decimal_str(item.current_value),
        "unit": item.unit,
        "due_date": item.due_date.isoformat() if item.due_date else None,
        "status": item.status,
        "progress_percent": _goal_progress_percent(item.current_value, item.target_value),
        "completed_at": item.completed_at.isoformat() if item.completed_at else None,
        "progress_logs": [goal_progress_to_dict(log) for log in logs],
        "created_at": item.created_at.isoformat(),
        "updated_at": item.updated_at.isoformat(),
    }


def list_goals(db: Session, status: str | None = None) -> list[dict[str, Any]]:
    query = _goals_query(status)
    goal_ids = select(Goal.id)
    if status:
        goal_ids = goal_ids.where(Goal.status == status)
    logs = _recent_progress_logs(db, goal_ids)
    return [goal_to_dict(item, logs.get(item.id, [])) for item in db.scalars(query).all()]


def _goals_query(status: str | None) -> Select:
    query = select(Goal).order_by(Goal.status.asc(), Goal.created_at.desc(), Goal.id)
    return query.where(Goal.status == status) if status else query


def page_goals(db: Session, limit: int, offset: int, status: str | None = None) -> dict[str, Any]:
    count = select(func.count(Goal.id))
    if status:
        count = count.where(Goal.status == status)
    items = db.scalars(_goals_query(status).limit(limit).offset(offset)).all()
    logs = _recent_progress_logs(db, [item.id for item in items])
    return {
        "items": [goal_to_dict(item, logs.get(item.id, [])) for item in items],
        "total": db.scalar(count),
    }


def get_goal(db: Session, item_id: str) -> Goal:
    item = db.scalar(
        select(Goal).options(selectinload(Goal.progress_logs)).where(Goal.id == item_id)
    )
    if not item:
        raise DomainError("找不到目標", 404, "goal_not_found")
    return item


def create_goal(db: Session, payload: GoalCreate) -> dict[str, Any]:
    item = Goal(
        title=payload.title.strip(),
        category=payload.category.strip(),
        description=payload.description.strip(),
        target_value=payload.target_value,
        current_value=payload.current_value,
        unit=payload.unit.strip(),
        due_date=payload.due_date,
        status="active",
    )
    _refresh_goal_status(item)
    db.add(item)
    if item.current_value > 0:
        db.add(
            GoalProgressLog(
                goal=item,
                record_date=date.today(),
                current_value=item.current_value,
                note="建立目標時的初始進度",
            )
        )
    db.commit()
    db.refresh(item)
    return goal_to_dict(item)


def update_goal(db: Session, item_id: str, payload: GoalPatch) -> dict[str, Any]:
    item = get_goal(db, item_id)
    data = payload.model_dump(exclude_unset=True)
    for field in ("title", "category", "description", "unit"):
        if field in data and data[field] is not None:
            setattr(item, field, data[field].strip())
    if "target_value" in data and data["target_value"] is not None:
        item.target_value = data["target_value"]
    if "due_date" in data:
        item.due_date = data["due_date"]
    _refresh_goal_status(item)
    db.commit()
    db.refresh(item)
    return goal_to_dict(item)


def update_goal_progress(db: Session, item_id: str, payload: GoalProgressCreate) -> dict[str, Any]:
    item = get_goal(db, item_id)
    item.current_value = payload.current_value
    _refresh_goal_status(item)
    db.add(
        GoalProgressLog(
            goal=item,
            record_date=payload.record_date,
            current_value=payload.current_value,
            note=payload.note.strip(),
        )
    )
    db.commit()
    db.refresh(item)
    return goal_to_dict(item)


def delete_goal(db: Session, item_id: str) -> None:
    item = get_goal(db, item_id)
    db.delete(item)
    db.commit()


def _load_quote(db: Session, item_id: str) -> Quote:
    quote = db.scalar(select(Quote).options(selectinload(Quote.items)).where(Quote.id == item_id))
    if not quote:
        raise DomainError("找不到報價單", 404, "quote_not_found")
    return quote


def _ensure_quote_number_available(
    db: Session, quote_number: str, current_id: str | None = None
) -> None:
    query = select(Quote).where(Quote.quote_number == quote_number)
    if current_id:
        query = query.where(Quote.id != current_id)
    if db.scalar(query):
        raise DomainError("報價單編號已存在，請換一個編號", 409, "quote_number_conflict")


def _apply_quote_payload(quote: Quote, payload: QuoteCreate | QuotePatch) -> None:
    quote.quote_number = payload.quote_number.strip()
    quote.client_name = payload.client_name.strip()
    quote.quote_date = payload.quote_date
    quote.tax_rate_bps = int(payload.tax_rate_percent * 100)
    quote.deposit_percent = payload.deposit_percent
    quote.notes = payload.notes.strip()


def save_quote(
    db: Session, payload: QuoteCreate | QuotePatch, item_id: str | None = None
) -> dict[str, Any]:
    quote = (
        _load_quote(db, item_id)
        if item_id
        else Quote(quote_number="", client_name="", quote_date=payload.quote_date)
    )
    _ensure_quote_number_available(db, payload.quote_number.strip(), item_id)
    _apply_quote_payload(quote, payload)
    if not item_id:
        db.add(quote)
        db.flush()
    quote.items.clear()
    for position, item in enumerate(payload.items):
        quote.items.append(
            QuoteItem(
                description=item.description.strip(),
                quantity_milliunits=quantity_to_milliunits(item.quantity),
                unit_price_minor=money_to_minor(item.unit_price, "單價"),
                position=position,
            )
        )
    db.commit()
    return quote_to_dict(_load_quote(db, quote.id))


def list_quotes(db: Session) -> list[dict[str, Any]]:
    quotes = db.scalars(
        select(Quote)
        .options(selectinload(Quote.items))
        .order_by(Quote.quote_date.desc(), Quote.created_at.desc())
    ).all()
    return [quote_to_dict(quote) for quote in quotes]


def delete_quote(db: Session, item_id: str) -> None:
    quote = _load_quote(db, item_id)
    db.delete(quote)
    db.commit()


def duplicate_quote(db: Session, item_id: str) -> dict[str, Any]:
    source = _load_quote(db, item_id)
    base = f"{source.quote_number}-COPY"
    number = base
    counter = 2
    while db.scalar(select(Quote).where(Quote.quote_number == number)):
        number = f"{base}-{counter}"
        counter += 1
    payload = QuoteCreate(
        quote_number=number,
        client_name=source.client_name,
        quote_date=date.today(),
        tax_rate_percent=Decimal(source.tax_rate_bps) / Decimal(100),
        deposit_percent=source.deposit_percent,
        notes=source.notes,
        items=[
            {
                "description": item.description,
                "quantity": quantity_from_milliunits(item.quantity_milliunits),
                "unit_price": Decimal(item.unit_price_minor),
            }
            for item in source.items
        ],
    )
    return save_quote(db, payload)


def list_portfolio(db: Session, search: str | None = None) -> list[dict[str, Any]]:
    query = _filter_portfolio(_portfolio_query(), search)
    return [portfolio_to_dict(item) for item in db.scalars(query).all()]


def page_portfolio(
    db: Session, limit: int, offset: int, search: str | None = None
) -> dict[str, Any]:
    query = _filter_portfolio(_portfolio_query(), search).limit(limit).offset(offset)
    count = _filter_portfolio(select(func.count(PortfolioItem.id)), search)
    return {
        "items": [portfolio_to_dict(item) for item in db.scalars(query).all()],
        "total": db.scalar(count),
    }


def _portfolio_query() -> Select:
    return (
        select(PortfolioItem)
        .options(selectinload(PortfolioItem.media))
        .order_by(PortfolioItem.date.desc(), PortfolioItem.time.desc(), PortfolioItem.id)
    )


def _filter_portfolio(query: Select, search: str | None) -> Select:
    if search:
        pattern = f"%{search.strip()}%"
        query = query.where(
            or_(
                PortfolioItem.project.ilike(pattern),
                PortfolioItem.category.ilike(pattern),
                PortfolioItem.content.ilike(pattern),
            )
        )
    return query


def get_portfolio(db: Session, item_id: str) -> PortfolioItem:
    item = db.scalar(
        select(PortfolioItem)
        .options(selectinload(PortfolioItem.media))
        .execution_options(populate_existing=True)
        .where(PortfolioItem.id == item_id)
    )
    if not item:
        raise DomainError("找不到作品", 404, "portfolio_not_found")
    return item


# 圖片紀錄的新增與刪除一次只做一個：排序不重號、斷線重試不會存成兩張、刪作品時不漏掉剛傳完的圖。
_media_lock = threading.Lock()


def _require_portfolio(db: Session, item_id: str) -> None:
    if not db.scalar(select(PortfolioItem.id).where(PortfolioItem.id == item_id)):
        raise DomainError("找不到作品", 404, "portfolio_not_found")


def _commit_new_media(
    db: Session, media_dir: Path, item_id: str, rows: list[PortfolioMedia]
) -> list[PortfolioMedia]:
    """依序把圖片接在作品後面，回傳真正新增的那些；同一件作品裡內容相同的檔案刪掉不建紀錄。

    作品集沒有刪除單張圖片的功能，所以重複的必須在寫入前擋下。
    """
    mine = PortfolioMedia.portfolio_item_id == item_id

    def stored_keys(size: int) -> list[str]:
        same_size = select(PortfolioMedia.storage_key).where(
            mine, PortfolioMedia.size_bytes == size
        )
        return list(db.scalars(same_size))

    with _media_lock:
        _require_portfolio(db, item_id)
        added, repeated = split_identical(media_dir, rows, stored_keys)
        last = db.scalar(select(func.max(PortfolioMedia.position)).where(mine))
        for position, row in enumerate(added, 0 if last is None else last + 1):
            row.position = position
        db.add_all(added)
        db.commit()
    discard_files(media_dir / row.storage_key for row in repeated)
    return added


async def add_media(
    db: Session, settings: Settings, item_id: str, files: list[UploadFile]
) -> tuple[list[PortfolioMedia], int]:
    """存下作品圖片；任何一張失敗就整批還原。回傳新增的圖片與略過的重複張數。"""
    await run_in_threadpool(_require_portfolio, db, item_id)
    # 驗證和存檔可能要等很久，期間不占用資料庫連線。
    await run_in_threadpool(db.rollback)
    images = await store_images(settings, item_id, files)
    rows = [
        PortfolioMedia(
            id=image.id,
            portfolio_item_id=item_id,
            storage_key=image.storage_key,
            original_name=image.original_name,
            mime_type=image.mime_type,
            size_bytes=image.size_bytes,
            missing=False,
        )
        for image in images
    ]
    try:
        added = await run_in_threadpool(_commit_new_media, db, settings.media_dir, item_id, rows)
    except Exception:
        discard_files(image.path for image in images)
        raise
    for media in added:
        request_variants(settings, media.id, settings.media_dir / media.storage_key)
    return added, len(rows) - len(added)


def create_portfolio(db: Session, payload: PortfolioCreate) -> dict[str, Any]:
    item = PortfolioItem(
        date=payload.date,
        time=parse_time(payload.time),
        project=payload.project.strip(),
        category=payload.category.strip() or "未分類",
        content=payload.content.strip(),
    )
    db.add(item)
    db.commit()
    return portfolio_to_dict(get_portfolio(db, item.id))


def update_portfolio(db: Session, item_id: str, payload: PortfolioPatch) -> dict[str, Any]:
    item = get_portfolio(db, item_id)
    data = payload.model_dump(exclude_unset=True)
    if "date" in data and data["date"] is not None:
        item.date = data["date"]
    if "time" in data:
        item.time = parse_time(data["time"])
    for field in ("project", "category", "content"):
        if field in data and data[field] is not None:
            setattr(item, field, data[field].strip())
    db.commit()
    return portfolio_to_dict(get_portfolio(db, item.id))


def delete_portfolio(db: Session, settings: Settings, item_id: str) -> None:
    with _media_lock:
        item = get_portfolio(db, item_id)
        mark_for_deletion(db, [(media.id, media.storage_key) for media in item.media])
        db.delete(item)
        db.commit()
    purge_marked_files(db, settings)


def get_media(db: Session, media_id: str) -> PortfolioMedia:
    item = db.get(PortfolioMedia, media_id)
    if not item:
        raise DomainError("找不到圖片", 404, "media_not_found")
    return item


def dashboard(db: Session, month: str, selected_date: date) -> dict[str, Any]:
    start = month_start(month)
    end = next_month(start)
    works = db.scalars(
        select(WorkRecord).where(WorkRecord.date >= start, WorkRecord.date < end)
    ).all()
    practices = db.scalars(
        select(PracticeRecord).where(PracticeRecord.date >= start, PracticeRecord.date < end)
    ).all()
    todos = db.scalars(
        select(Todo).where(Todo.date == selected_date).order_by(Todo.time.asc())
    ).all()
    # 指定日期的工作：精確日期的紀錄，加上同月份的「整月」(record_day=0) 紀錄。
    # 整月紀錄的 date 欄位只是相容排序用的月初日期，不能當成實際發生日。
    day_works = db.scalars(
        select(WorkRecord)
        .where(
            or_(
                (WorkRecord.date == selected_date) & (WorkRecord.record_day != 0),
                (WorkRecord.record_day == 0)
                & (WorkRecord.record_month == selected_date.strftime("%Y-%m")),
            )
        )
        .order_by(WorkRecord.record_day.desc(), WorkRecord.created_at.desc())
    ).all()
    day_practice = db.scalars(
        select(PracticeRecord)
        .where(PracticeRecord.date == selected_date)
        .order_by(PracticeRecord.created_at.desc())
    ).all()
    day_goals = db.scalars(
        select(Goal)
        .options(selectinload(Goal.progress_logs))
        .where(Goal.due_date == selected_date)
        .order_by(Goal.status.asc(), Goal.created_at.desc())
    ).all()
    day_total = len(todos) + len(day_works) + len(day_practice)
    day_total += len(day_goals)
    day_completed = sum(item.completed for item in todos + day_works + day_practice)
    day_completed += sum(item.status == "completed" for item in day_goals)
    recent_work = db.scalars(
        select(WorkRecord).order_by(WorkRecord.created_at.desc()).limit(5)
    ).all()
    recent_practice = db.scalars(
        select(PracticeRecord).order_by(PracticeRecord.created_at.desc()).limit(5)
    ).all()
    goals = dict(db.execute(select(Goal.status, func.count(Goal.id)).group_by(Goal.status)).all())
    recent = sorted(
        [
            {
                "kind": "work",
                "title": item.name,
                "date": item.date.isoformat(),
                "month": item.record_month,
                "day": item.record_day,
                "created_at": item.created_at.isoformat(),
            }
            for item in recent_work
        ]
        + [
            {
                "kind": "practice",
                "title": item.piece,
                "date": item.date.isoformat(),
                "created_at": item.created_at.isoformat(),
            }
            for item in recent_practice
        ],
        key=lambda row: row["created_at"],
        reverse=True,
    )[:8]
    daily = (
        [{"kind": "todo", **todo_to_dict(item)} for item in todos]
        + [{"kind": "work", **work_to_dict(item)} for item in day_works]
        + [{"kind": "practice", **practice_to_dict(item)} for item in day_practice]
        + [{"kind": "goal", **goal_to_dict(item)} for item in day_goals]
    )
    return {
        "month": month,
        "date": selected_date.isoformat(),
        "income": money_str(sum(item.income_minor for item in works)),
        "work_minutes": sum(item.work_minutes for item in works),
        "practice_seconds": sum(item.duration_seconds for item in practices),
        "active_goals": goals.get("active", 0),
        "completed_goals": goals.get("completed", 0),
        "completion_rate": completion_rate(day_total, day_completed),
        "daily": daily,
        "recent": recent,
    }


def analytics(db: Session, months: int = 6) -> list[dict[str, Any]]:
    months = max(1, min(months, 24))
    # 先由資料庫按月加總，不把每一筆紀錄讀進記憶體。
    works = db.execute(
        select(
            func.min(WorkRecord.date).label("date"),
            func.sum(WorkRecord.income_minor).label("income_minor"),
            func.sum(WorkRecord.work_minutes).label("work_minutes"),
        ).group_by(func.strftime("%Y-%m", WorkRecord.date))
    ).all()
    practices = db.execute(
        select(
            func.min(PracticeRecord.date).label("date"),
            func.sum(PracticeRecord.duration_seconds).label("duration_seconds"),
        ).group_by(func.strftime("%Y-%m", PracticeRecord.date))
    ).all()
    return aggregate_months(
        [(row.date, row.income_minor, row.work_minutes) for row in works],
        [(row.date, row.duration_seconds) for row in practices],
        months,
    )


def _export_goals(db: Session) -> list[dict[str, Any]]:
    """匯出用：附上完整的進度紀錄（清單 API 只給最近幾筆）。"""
    query = _goals_query(None).options(selectinload(Goal.progress_logs))
    return [goal_to_dict(item, item.progress_logs) for item in db.scalars(query).all()]


EXPORT_SECTIONS = (
    ("works", list_works),
    ("todos", list_todos),
    ("practice", list_practice),
    ("goals", _export_goals),
    ("quotes", list_quotes),
    ("portfolio", list_portfolio),
    ("albums", export_albums),
)


def iter_export_json(db: Session) -> Iterator[str]:
    """分段產生匯出 JSON（縮排 2 格）；開頭先送出，讓下載立即開始。"""
    exported_at = datetime.now(UTC).replace(tzinfo=None).isoformat() + "Z"
    yield f'{{\n  "version": 1,\n  "exported_at": "{exported_at}"'
    for name, load in EXPORT_SECTIONS:
        rows = load(db)
        yield f',\n  "{name}": ['
        for index, row in enumerate(rows):
            body = json.dumps(row, ensure_ascii=False, indent=2).replace("\n", "\n    ")
            yield f"{',' if index else ''}\n    {body}"
        yield "\n  ]" if rows else "]"
    yield "\n}"


def get_setting(db: Session, key: str, default: str = "") -> str:
    item = db.get(AppSetting, key)
    return item.value if item else default
