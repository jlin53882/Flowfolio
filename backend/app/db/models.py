from __future__ import annotations

import uuid
from datetime import UTC, date, datetime
from decimal import Decimal

from sqlalchemy import (
    Boolean,
    CheckConstraint,
    Date,
    DateTime,
    ForeignKey,
    Integer,
    Numeric,
    String,
    Text,
    Time,
)
from sqlalchemy.orm import Mapped, mapped_column, relationship

from .base import Base


def new_id() -> str:
    return str(uuid.uuid4())


def utc_now() -> datetime:
    return datetime.now(UTC).replace(tzinfo=None)


class TimestampMixin:
    created_at: Mapped[datetime] = mapped_column(DateTime, default=utc_now, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, default=utc_now, onupdate=utc_now, nullable=False
    )


class Quote(Base, TimestampMixin):
    __tablename__ = "quotes"
    __table_args__ = (
        CheckConstraint("tax_rate_bps >= 0 AND tax_rate_bps <= 10000", name="quote_tax_rate"),
        CheckConstraint(
            "deposit_percent >= 0 AND deposit_percent <= 100", name="quote_deposit_percent"
        ),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    quote_number: Mapped[str] = mapped_column(String(80), unique=True, nullable=False, index=True)
    client_name: Mapped[str] = mapped_column(String(200), nullable=False)
    quote_date: Mapped[date] = mapped_column(Date, nullable=False)
    status: Mapped[str] = mapped_column(String(20), default="draft", nullable=False, index=True)
    tax_rate_bps: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    deposit_percent: Mapped[int] = mapped_column(Integer, default=30, nullable=False)
    notes: Mapped[str] = mapped_column(Text, default="", nullable=False)

    items: Mapped[list[QuoteItem]] = relationship(
        back_populates="quote", cascade="all, delete-orphan", order_by="QuoteItem.position"
    )
    works: Mapped[list[WorkRecord]] = relationship(back_populates="quote")


class QuoteItem(Base):
    __tablename__ = "quote_items"
    __table_args__ = (
        CheckConstraint("quantity_milliunits >= 0", name="quote_item_quantity"),
        CheckConstraint("unit_price_minor >= 0", name="quote_item_price"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    quote_id: Mapped[str] = mapped_column(
        ForeignKey("quotes.id", ondelete="CASCADE"), nullable=False, index=True
    )
    position: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    description: Mapped[str] = mapped_column(String(300), nullable=False)
    quantity_milliunits: Mapped[int] = mapped_column(Integer, nullable=False, default=1000)
    unit_price_minor: Mapped[int] = mapped_column(Integer, nullable=False, default=0)

    quote: Mapped[Quote] = relationship(back_populates="items")


class WorkRecord(Base, TimestampMixin):
    __tablename__ = "work_records"
    __table_args__ = (
        CheckConstraint("income_minor >= 0", name="work_income"),
        CheckConstraint("work_minutes >= 0", name="work_minutes"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    date: Mapped[date] = mapped_column(Date, nullable=False, index=True)
    # date 保留有效日期作為相容排序；record_day=0 代表整個月份。
    record_month: Mapped[str] = mapped_column(String(7), nullable=False, index=True)
    record_day: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    name: Mapped[str] = mapped_column(String(200), nullable=False)
    work_type: Mapped[str] = mapped_column(String(80), nullable=False, default="一般")
    income_minor: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    work_minutes: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    notes: Mapped[str] = mapped_column(Text, default="", nullable=False)
    completed: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    quote_id: Mapped[str | None] = mapped_column(
        ForeignKey("quotes.id", ondelete="SET NULL"), nullable=True
    )

    quote: Mapped[Quote | None] = relationship(back_populates="works")


class Todo(Base, TimestampMixin):
    __tablename__ = "todos"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    date: Mapped[date] = mapped_column(Date, nullable=False, index=True)
    time: Mapped[str | None] = mapped_column(Time, nullable=True)
    location: Mapped[str] = mapped_column(String(200), default="", nullable=False)
    title: Mapped[str] = mapped_column(String(200), nullable=False)
    completed: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)


class PracticeRecord(Base, TimestampMixin):
    __tablename__ = "practice_records"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    date: Mapped[date] = mapped_column(Date, nullable=False, index=True)
    piece: Mapped[str] = mapped_column(String(200), nullable=False)
    duration_seconds: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    notes: Mapped[str] = mapped_column(Text, default="", nullable=False)
    completed: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)


class Goal(Base, TimestampMixin):
    __tablename__ = "goals"
    __table_args__ = (
        CheckConstraint("target_value > 0", name="goal_target_value"),
        CheckConstraint("current_value >= 0", name="goal_current_value"),
        CheckConstraint("status IN ('active', 'completed')", name="goal_status"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    title: Mapped[str] = mapped_column(String(200), nullable=False)
    category: Mapped[str] = mapped_column(String(100), default="未分類", nullable=False, index=True)
    description: Mapped[str] = mapped_column(Text, default="", nullable=False)
    target_value: Mapped[Decimal] = mapped_column(Numeric(12, 3), nullable=False)
    current_value: Mapped[Decimal] = mapped_column(Numeric(12, 3), default=0, nullable=False)
    unit: Mapped[str] = mapped_column(String(40), default="次", nullable=False)
    due_date: Mapped[date | None] = mapped_column(Date, nullable=True, index=True)
    status: Mapped[str] = mapped_column(String(20), default="active", nullable=False, index=True)
    completed_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)

    progress_logs: Mapped[list[GoalProgressLog]] = relationship(
        back_populates="goal",
        cascade="all, delete-orphan",
        # 進度回報以實際建立時間為主，避免補登較早日期時被初始進度蓋過。
        order_by="GoalProgressLog.created_at.desc(), GoalProgressLog.record_date.desc()",
    )


class GoalProgressLog(Base):
    __tablename__ = "goal_progress_logs"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    goal_id: Mapped[str] = mapped_column(
        ForeignKey("goals.id", ondelete="CASCADE"), nullable=False, index=True
    )
    record_date: Mapped[date] = mapped_column(Date, nullable=False, index=True)
    current_value: Mapped[Decimal] = mapped_column(Numeric(12, 3), nullable=False)
    note: Mapped[str] = mapped_column(Text, default="", nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=utc_now, nullable=False)

    goal: Mapped[Goal] = relationship(back_populates="progress_logs")


class PortfolioItem(Base, TimestampMixin):
    __tablename__ = "portfolio_items"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    date: Mapped[date] = mapped_column(Date, nullable=False, index=True)
    time: Mapped[str | None] = mapped_column(Time, nullable=True)
    project: Mapped[str] = mapped_column(String(200), nullable=False)
    category: Mapped[str] = mapped_column(String(100), default="未分類", nullable=False, index=True)
    content: Mapped[str] = mapped_column(Text, default="", nullable=False)

    media: Mapped[list[PortfolioMedia]] = relationship(
        back_populates="portfolio_item",
        cascade="all, delete-orphan",
        order_by="PortfolioMedia.position",
    )


class PortfolioMedia(Base):
    __tablename__ = "portfolio_media"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    portfolio_item_id: Mapped[str] = mapped_column(
        ForeignKey("portfolio_items.id", ondelete="CASCADE"), nullable=False, index=True
    )
    storage_key: Mapped[str] = mapped_column(String(200), unique=True, nullable=False)
    original_name: Mapped[str] = mapped_column(String(255), nullable=False)
    mime_type: Mapped[str] = mapped_column(String(100), nullable=False)
    size_bytes: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    position: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    missing: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)

    portfolio_item: Mapped[PortfolioItem] = relationship(back_populates="media")


class PhotoAlbum(Base, TimestampMixin):
    """照片庫相簿；和作品集互相獨立。"""

    __tablename__ = "photo_albums"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    name: Mapped[str] = mapped_column(String(100), unique=True, nullable=False)

    photos: Mapped[list[Photo]] = relationship(
        back_populates="album", cascade="all, delete-orphan", passive_deletes=True
    )


class Photo(Base):
    __tablename__ = "photos"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    album_id: Mapped[str] = mapped_column(
        ForeignKey("photo_albums.id", ondelete="CASCADE"), nullable=False, index=True
    )
    storage_key: Mapped[str] = mapped_column(String(200), unique=True, nullable=False)
    original_name: Mapped[str] = mapped_column(String(255), nullable=False)
    mime_type: Mapped[str] = mapped_column(String(100), nullable=False)
    size_bytes: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    taken_date: Mapped[date] = mapped_column(Date, nullable=False, index=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=utc_now, nullable=False)
    # "photo" 或 "video"；以下欄位只有影片會填。poster_key 是封面圖（縮圖由它產生）。
    kind: Mapped[str] = mapped_column(
        String(10), nullable=False, default="photo", server_default="photo"
    )
    duration_ms: Mapped[int | None] = mapped_column(Integer)
    width: Mapped[int | None] = mapped_column(Integer)
    height: Mapped[int | None] = mapped_column(Integer)
    video_codec: Mapped[str | None] = mapped_column(String(20))
    poster_key: Mapped[str | None] = mapped_column(String(200))

    album: Mapped[PhotoAlbum] = relationship(back_populates="photos")


class AppSetting(Base):
    __tablename__ = "app_settings"
    key: Mapped[str] = mapped_column(String(100), primary_key=True)
    value: Mapped[str] = mapped_column(Text, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, default=utc_now, onupdate=utc_now, nullable=False
    )


class LegacyImportRun(Base):
    __tablename__ = "legacy_import_runs"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    source_path: Mapped[str] = mapped_column(Text, nullable=False)
    source_sha256: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    dry_run: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    report_json: Mapped[str] = mapped_column(Text, nullable=False, default="{}")
    created_at: Mapped[datetime] = mapped_column(DateTime, default=utc_now, nullable=False)


class LegacyImportItem(Base):
    __tablename__ = "legacy_import_items"
    __table_args__ = (
        CheckConstraint(
            "category IN ('works', 'todos', 'practice', 'portfolio')", name="legacy_category"
        ),
    )
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    source_sha256: Mapped[str] = mapped_column(String(64), nullable=False)
    category: Mapped[str] = mapped_column(String(20), nullable=False)
    source_index: Mapped[int] = mapped_column(Integer, nullable=False)
    content_sha256: Mapped[str] = mapped_column(String(64), nullable=False)
    target_id: Mapped[str | None] = mapped_column(String(36), nullable=True)
    status: Mapped[str] = mapped_column(String(20), nullable=False)
    detail: Mapped[str] = mapped_column(Text, nullable=False, default="")
    created_at: Mapped[datetime] = mapped_column(DateTime, default=utc_now, nullable=False)
