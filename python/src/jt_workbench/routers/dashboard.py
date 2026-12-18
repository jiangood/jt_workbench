from __future__ import annotations

import calendar
import re
from datetime import date, timedelta, datetime
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Depends, Request
from lunar_python import Solar
from sqlalchemy import func, select

from open_admin import DbSession, get_current_user, ok
from jt_workbench.models import BookProgress, Reminder, ZsxqTopic
from jt_workbench.services import book_library
from jt_workbench.services.reminder import offsets_of

SHANGHAI = ZoneInfo("Asia/Shanghai")
router = APIRouter(prefix="/dashboard", dependencies=[Depends(get_current_user)])


def _today() -> date:
    return datetime.now(SHANGHAI).date()


def _next_lunar_yearly(row: Reminder, today: date, horizon: date) -> date | None:
    kind = (row.type or "").strip().lower()
    if kind != "yearly":
        return None
    month = row.lunar_month
    day = row.lunar_day
    if month is None or day is None:
        return None
    want_month = -int(month) if bool(row.lunar_leap) else int(month)
    current = today
    while current <= horizon:
        try:
            lunar = Solar.fromYmd(current.year, current.month, current.day).getLunar()
            if int(lunar.getMonth()) == want_month and int(lunar.getDay()) == int(day):
                return current
        except Exception:
            pass
        current += timedelta(days=1)
    return None


def _monthly_hit(anchor: date, day: date) -> bool:
    max_day = calendar.monthrange(day.year, day.month)[1]
    return day.day == min(anchor.day, max_day)


def _yearly_hit(anchor: date, day: date) -> bool:
    if anchor.month != day.month:
        return False
    max_day = calendar.monthrange(day.year, day.month)[1]
    return day.day == min(anchor.day, max_day)


def _dashboard_next_event(row: Reminder, today: date, horizon: date) -> date | None:
    if bool(row.lunar):
        return _next_lunar_yearly(row, today, horizon)
    anchor = row.event_date
    if anchor is None:
        return None
    kind = (row.type or "").strip().lower()
    if kind == "":
        if today <= anchor <= horizon:
            return anchor
        return None
    start = anchor if anchor > today else today
    current = start
    while current <= horizon:
        if current < anchor:
            current += timedelta(days=1)
            continue
        if kind == "daily":
            return current
        if kind == "weekly":
            if (current - anchor).days % 7 == 0:
                return current
        elif kind == "monthly":
            if _monthly_hit(anchor, current):
                return current
        elif kind == "yearly":
            if _yearly_hit(anchor, current):
                return current
        else:
            return None
        current += timedelta(days=1)
    return None


def _build_reminders(db) -> dict:
    enabled = db.execute(select(Reminder).where(Reminder.enabled.is_(True))).scalars().all()
    today = _today()
    horizon = today + timedelta(days=30)
    upcoming: list[dict] = []
    for row in enabled:
        next_day = _dashboard_next_event(row, today, horizon)
        if next_day is None:
            continue
        upcoming.append(
            {
                "id": row.id,
                "title": row.title,
                "type": row.type,
                "lunar": bool(row.lunar),
                "lunarMonth": row.lunar_month,
                "lunarDay": row.lunar_day,
                "lunarLeap": bool(row.lunar_leap),
                "eventDate": next_day.isoformat(),
                "remindAt": row.remind_at,
                "offsets": sorted(set(offsets_of(row)), reverse=True),
                "daysLeft": (next_day - today).days,
            }
        )
    upcoming.sort(
        key=lambda item: (
            item["daysLeft"],
            str(item.get("remindAt") or "09:00"),
            str(item.get("title") or ""),
        )
    )
    return {"upcoming": upcoming[:4], "enabled": len(enabled)}


def _build_books(db, settings) -> dict:
    rows = db.execute(
        select(BookProgress)
        .where(BookProgress.last_read_at.is_not(None))
        .order_by(BookProgress.last_read_at.desc())
        .limit(3)
    ).scalars().all()
    if not rows:
        return {"recent": []}
    try:
        items = {item["r2Key"]: item for item in book_library.list_items(settings)}
    except Exception:
        items = {}
    recent = []
    for row in rows:
        item = items.get(row.book_key)
        if item is None:
            continue
        data = book_library.serialize(item, row)
        recent.append(
            {
                "id": data["id"],
                "title": data["title"],
                "author": data["author"],
                "coverUrl": data["coverUrl"],
                "progress": data["progress"],
                "status": data["status"],
                "lastReadAt": data["lastReadAt"],
            }
        )
    return {"recent": recent}


def _preview(text: str | None, limit: int = 120) -> str:
    if text is None:
        return ""
    value = re.sub(r"\s+", " ", text).strip()
    if len(value) <= limit:
        return value
    return value[:limit] + "…"


def _build_zsxq(db) -> dict:
    main_filter = (
        (ZsxqTopic.column_id.is_(None)) | (ZsxqTopic.column_id == "")
    ) & ((ZsxqTopic.visible.is_(None)) | (ZsxqTopic.visible.is_(True)))
    rows = db.execute(
        select(ZsxqTopic)
        .where(main_filter)
        .order_by(ZsxqTopic.last_comment_time.desc(), ZsxqTopic.source_create_time.desc())
        .limit(3)
    ).scalars().all()
    total = db.scalar(select(func.count()).select_from(ZsxqTopic).where(main_filter)) or 0
    latest = [
        {
            "id": row.id,
            "preview": _preview(row.digest, 120),
            "time": row.last_comment_time if row.last_comment_time is not None else row.source_create_time,
        }
        for row in rows
    ]
    return {"latest": latest, "total": int(total)}


@router.get("/summary")
def summary(request: Request, db: DbSession):
    return ok(
        {
            "reminders": _build_reminders(db),
            "books": _build_books(db, request.app.state.settings),
            "zsxq": _build_zsxq(db),
        }
    )
