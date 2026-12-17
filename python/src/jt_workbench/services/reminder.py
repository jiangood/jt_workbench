from __future__ import annotations

import time
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

from lunar_python import Solar
from sqlalchemy import select

from open_admin import BusinessException, JobResult
from open_admin.core.config_specs import ConfigService
from open_admin.core.mail import MailMessage, MailService
from open_admin.models import uuid7
from jt_workbench.models import Reminder
from jt_workbench.util import audit_fields, iso_date

SHANGHAI = ZoneInfo("Asia/Shanghai")
DEFAULT_LOOKAHEAD_DAYS = 400
PREVIEW_LOOKAHEAD_DAYS = 366 * 5
WEEKDAYS = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"]
DEFAULT_TIME = (9, 0)
_outcome_running = False


def normalize_type(value: str | None) -> str:
    return (value or "").strip().lower()


def parse_offsets_json(raw: str | None) -> list[int]:
    result: list[int] = []
    if raw:
        for part in str(raw).split(","):
            try:
                value = int(part.strip())
            except ValueError:
                continue
            if value >= 0 and value not in result:
                result.append(value)
    return result


def offsets_of(row: Reminder | dict) -> list[int]:
    if isinstance(row, dict):
        raw = row.get("remindOffsetsJson")
        single = row.get("remindOffsets")
    else:
        raw = row.remind_offsets_json
        single = row.remind_offsets
    offsets = parse_offsets_json(raw)
    if not offsets and single is not None:
        offsets = [max(0, int(single))]
    if not offsets:
        offsets = [0]
    return offsets


def _lunar_of(day: date):
    return Solar.fromYmd(day.year, day.month, day.day).getLunar()


def _clamp_day(anchor: date, day: date) -> int:
    import calendar

    return min(anchor.day, calendar.monthrange(day.year, day.month)[1])


def matches(row: Reminder, day: date) -> bool:
    if row is None or day is None:
        return False
    if bool(row.lunar):
        if normalize_type(row.type) != "yearly":
            return False
        month = row.lunar_month
        lunar_day = row.lunar_day
        if month is None or lunar_day is None:
            return False
        want_month = -int(month) if bool(row.lunar_leap) else int(month)
        try:
            lunar = _lunar_of(day)
            return int(lunar.getMonth()) == want_month and int(lunar.getDay()) == int(lunar_day)
        except Exception:
            return False
    anchor = row.event_date
    if anchor is None or day < anchor:
        return False
    kind = normalize_type(row.type)
    if kind == "":
        return day == anchor
    if kind == "daily":
        return True
    if kind == "weekly":
        return (day - anchor).days % 7 == 0
    if kind == "monthly":
        return day.day == _clamp_day(anchor, day)
    if kind == "yearly":
        return day.month == anchor.month and day.day == _clamp_day(anchor, day)
    return False


def next_occurrence(row: Reminder, start: date, lookahead_days: int = DEFAULT_LOOKAHEAD_DAYS) -> date | None:
    if row is None or start is None:
        return None
    anchor = row.event_date
    if anchor is not None and anchor > start + timedelta(days=lookahead_days):
        return anchor
    limit = start + timedelta(days=max(0, lookahead_days))
    current = start
    while current <= limit:
        if matches(row, current):
            return current
        current += timedelta(days=1)
    return None


def due_occurrence(row: Reminder, today: date, offsets: list[int]) -> date | None:
    for offset in offsets:
        candidate = today + timedelta(days=max(0, int(offset)))
        if matches(row, candidate):
            return candidate
    return None


def _preview_row(payload: dict) -> Reminder:
    lunar = bool(payload.get("lunar"))
    row = Reminder()
    row.lunar = lunar
    row.type = "yearly" if lunar else (str(payload.get("type") or "").strip() or None)
    row.event_date = None if lunar else _parse_date(payload.get("eventDate"))
    row.lunar_month = payload.get("lunarMonth") if lunar else None
    row.lunar_day = payload.get("lunarDay") if lunar else None
    row.lunar_leap = bool(payload.get("lunarLeap")) and lunar
    return row


def _parse_date(value) -> date | None:
    if value is None or value == "":
        return None
    if isinstance(value, datetime):
        return value.date()
    if isinstance(value, date):
        return value
    text = str(value).strip()
    if not text:
        return None
    try:
        return date.fromisoformat(text[:10])
    except ValueError:
        return None


def _lunar_text(day: date) -> str | None:
    try:
        lunar = _lunar_of(day)
        return f"{lunar.getMonthInChinese()}月{lunar.getDayInChinese()}"
    except Exception:
        return None


def serialize_reminder(row: Reminder) -> dict:
    data = audit_fields(row)
    data.update(
        {
            "title": row.title,
            "description": row.description,
            "type": row.type,
            "lunar": row.lunar,
            "lunarMonth": row.lunar_month,
            "lunarDay": row.lunar_day,
            "lunarLeap": row.lunar_leap,
            "remindOffsets": row.remind_offsets,
            "remindOffsetsJson": row.remind_offsets_json,
            "remindAt": row.remind_at,
            "eventDate": iso_date(row.event_date),
            "lastSentAt": row.last_sent_at,
            "lastError": row.last_error,
            "enabled": row.enabled,
        }
    )
    return data


def _today_local() -> date:
    return datetime.now(SHANGHAI).date()


def _now_local() -> datetime:
    return datetime.now(SHANGHAI)


def _sent_today(row: Reminder, today: date) -> bool:
    if row.last_sent_at is None:
        return False
    sent = datetime.fromtimestamp(int(row.last_sent_at) / 1000.0, SHANGHAI).date()
    return sent >= today


def _is_single_expired(row: Reminder, today: date) -> bool:
    return (
        not bool(row.lunar)
        and normalize_type(row.type) == ""
        and row.event_date is not None
        and row.event_date < today
    )


def _status_of(row: Reminder, sent_today: bool, expired: bool) -> str:
    if row.last_error and str(row.last_error).strip():
        return "error"
    single = normalize_type(row.type) == ""
    if not bool(row.enabled):
        return "done" if single and row.last_sent_at is not None else "disabled"
    if sent_today:
        return "sent"
    if expired:
        return "expired"
    return "pending"


def _build_row(row: Reminder, today: date) -> dict:
    view = serialize_reminder(row)
    next_day = next_occurrence(row, today)
    days = (next_day - today).days if next_day else None
    expired = next_day is None and _is_single_expired(row, today)
    sent_today = _sent_today(row, today)
    view["countdownDays"] = days
    view["nextOccurrenceDate"] = next_day.isoformat() if next_day else None
    view["expired"] = expired
    view["sentToday"] = sent_today
    view["status"] = _status_of(row, sent_today, expired)
    return {"row": row, "view": view, "next": next_day, "days": days, "expired": expired}


def search_rows(
    db, keyword: str | None, type_filter: str | None, enabled: bool | None
) -> list[Reminder]:
    stmt = select(Reminder)
    rows = db.execute(stmt).scalars().all()
    result: list[Reminder] = []
    kw = (keyword or "").strip().lower()
    for row in rows:
        if kw and kw not in (row.title or "").lower() and kw not in (row.description or "").lower():
            continue
        if type_filter and row.type != type_filter:
            continue
        if enabled is not None and bool(row.enabled) != bool(enabled):
            continue
        result.append(row)
    return result


def page_payload_reminders(
    db,
    *,
    keyword: str | None,
    type_filter: str | None,
    enabled: bool | None,
    scope: str | None,
    page_no: int,
    size: int,
) -> dict:
    today = _today_local()
    all_rows = [_build_row(row, today) for row in search_rows(db, keyword, type_filter, enabled)]
    today_count = sum(1 for item in all_rows if item["days"] == 0)
    week_count = sum(1 for item in all_rows if item["days"] is not None and 0 <= item["days"] <= 7)

    scope_key = (scope or "").strip().lower()
    filtered = []
    for item in all_rows:
        if scope_key == "today" and item["days"] != 0:
            continue
        if scope_key == "week" and not (item["days"] is not None and 0 <= item["days"] <= 7):
            continue
        if scope_key == "overdue" and not item["expired"]:
            continue
        filtered.append(item)

    filtered.sort(key=lambda item: item["row"].update_time or datetime.min, reverse=True)
    filtered.sort(
        key=lambda item: (
            not bool(item["row"].enabled),
            item["next"] is None,
            item["next"] or date.max,
        )
    )
    total = len(filtered)
    if page_no < 1:
        page_no = 1
    start = min((page_no - 1) * size, total)
    content = [item["view"] for item in filtered[start:start + size]]
    payload = {
        "page": page_no,
        "size": size,
        "content": content,
        "empty": total == 0,
        "first": page_no <= 1,
        "last": page_no >= ((total + size - 1) // size) if total else True,
        "number": page_no,
        "numberOfElements": len(content),
        "totalPages": (total + size - 1) // size if total else 0,
        "totalElements": total,
        "summary": f"共 {len(all_rows)} 条 · 今天 {today_count} 条 · 7 天内 {week_count} 条",
    }
    return payload


def preview_occurrences(payload: dict) -> list[dict]:
    row = _preview_row(payload)
    lunar = bool(row.lunar)
    if lunar and (row.lunar_month is None or row.lunar_day is None):
        return []
    if not lunar and row.event_date is None:
        return []
    today = _today_local()
    cursor = today
    result: list[dict] = []
    for _ in range(3):
        next_day = next_occurrence(row, cursor, PREVIEW_LOOKAHEAD_DAYS)
        if next_day is None:
            break
        item = {
            "date": next_day.isoformat(),
            "weekday": WEEKDAYS[next_day.weekday()],
            "days": (next_day - today).days,
        }
        if lunar:
            item["lunar"] = _lunar_text(next_day)
        result.append(item)
        cursor = next_day + timedelta(days=1)
    return result


def _normalize_time(value: str | None) -> str | None:
    text = (value or "").strip()
    if not text:
        return "09:00"
    import re

    return text if re.match(r"^([01]\d|2[0-3]):[0-5]\d$", text) else None


def save_reminder(db, payload: dict) -> Reminder:
    title = (payload.get("title") or "").strip()
    if not title:
        raise BusinessException("请填写标题")
    lunar = bool(payload.get("lunar"))
    raw_type = payload.get("type")
    kind = "yearly" if lunar else (str(raw_type).strip() if raw_type and str(raw_type).strip() else None)
    if lunar and (payload.get("lunarMonth") is None or payload.get("lunarDay") is None):
        raise BusinessException("请填写农历月日")
    event_date = None if lunar else _parse_date(payload.get("eventDate"))
    if not lunar and event_date is None:
        raise BusinessException("请选择事件日期")
    remind_at = _normalize_time(payload.get("remindAt"))
    if remind_at is None:
        raise BusinessException("提醒时刻格式应为 HH:mm，如 09:00")

    offsets = sorted(
        {min(3650, max(0, int(v))) for v in offsets_of(payload) if isinstance(v, (int, float, str))},
        reverse=True,
    ) or [0]

    row_id = (payload.get("id") or "").strip() if isinstance(payload.get("id"), str) else payload.get("id")
    if not row_id:
        row = Reminder(id=uuid7())
    else:
        row = db.get(Reminder, str(row_id))
        if row is None:
            raise BusinessException("提醒不存在")
    row.title = title
    row.description = (payload.get("description") or "").strip() or None
    row.type = kind
    row.lunar = lunar
    if lunar:
        row.lunar_month = payload.get("lunarMonth")
        row.lunar_day = payload.get("lunarDay")
        row.lunar_leap = bool(payload.get("lunarLeap"))
    else:
        row.lunar_month = None
        row.lunar_day = None
        row.lunar_leap = None
    row.remind_offsets = max(offsets)
    row.remind_offsets_json = ",".join(str(v) for v in offsets)
    row.remind_at = remind_at
    row.event_date = None if lunar else event_date
    enabled = payload.get("enabled")
    row.enabled = True if enabled is None else bool(enabled)
    db.add(row)
    db.flush()
    return row


def _mail_service(db, settings) -> MailService:
    return MailService(ConfigService(db, settings))


def is_mail_configured(db, settings) -> bool:
    return _mail_service(db, settings).is_configured()


def send_test_mail(db, settings) -> tuple[bool, str]:
    service = _mail_service(db, settings)
    if not service.is_configured():
        return False, "邮件通道未配置"
    try:
        result = service.try_send(
            MailMessage(
                subject="【提醒】邮件通道测试",
                html=(
                    "<p>这是一封来自个人工作台的测试邮件。</p>"
                    "<p style='color:#999;font-size:12px'>收到这封邮件说明提醒通道可用。</p>"
                ),
            )
        )
        if not result.get("success"):
            return False, f"发送失败：{result.get('error')}"
        return True, "测试邮件已发送"
    except Exception as exc:
        return False, f"发送异常：{exc}"


def _parse_time(value: str | None) -> tuple[int, int]:
    text = (value or "").strip()
    if not text:
        return DEFAULT_TIME
    try:
        hour, minute = text.split(":", 1)
        return int(hour), int(minute)
    except Exception:
        return DEFAULT_TIME


def _escape(value: str | None) -> str:
    if value is None:
        return ""
    return (
        str(value)
        .replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace('"', "&quot;")
    )


def _repeat_label(kind: str | None) -> str:
    if not kind or not kind.strip():
        return "单次"
    return {"daily": "每天", "weekly": "每周", "monthly": "每月", "yearly": "每年"}.get(
        kind.lower(), kind
    )


def _offset_label(offsets: list[int]) -> str:
    leads = sorted({o for o in offsets if o > 0}, reverse=True)
    if not leads:
        return "当天提醒"
    text = "提前 " + "/".join(str(v) for v in leads)
    return text + (" 天 + 当天" if 0 in offsets else " 天")


def _build_html(row: Reminder, occurrence: date, today: date, offsets: list[int]) -> str:
    parts = [f"<p><strong>{_escape(row.title)}</strong></p>"]
    if row.description and row.description.strip():
        parts.append(f"<p>{_escape(row.description)}</p>")
    days = (occurrence - today).days
    when = f"还有 {days} 天" if days > 0 else ("就是今天" if days == 0 else f"已过 {-days} 天")
    parts.append(f"<p>事件日期：{occurrence.isoformat()}（{when}）</p>")
    parts.append(
        f"<p style='color:#666'>{_repeat_label(row.type)} · {_offset_label(offsets)}</p>"
    )
    parts.append("<p style='color:#999;font-size:12px'>— 个人工作台</p>")
    return "".join(parts)


def scan(db, settings, logger, progress=None) -> JobResult:
    global _outcome_running
    if _outcome_running:
        return JobResult.skip("扫描正在进行，请稍后")
    _outcome_running = True
    try:
        rows = db.execute(select(Reminder).where(Reminder.enabled.is_(True))).scalars().all()
        if not rows:
            return JobResult.skip("没有启用的提醒")
        service = _mail_service(db, settings)
        today = _today_local()
        current_time = _now_local()
        sent = failed = skipped = 0
        for index, row in enumerate(rows, start=1):
            if progress:
                progress(f"扫描 {index}/{len(rows)}")
            outcome, _message = _deliver_with_service(db, service, row, today, current_time, logger)
            db.commit()
            if outcome == "SENT":
                sent += 1
            elif outcome == "FAILED":
                failed += 1
            else:
                skipped += 1
        message = f"扫描 {len(rows)} 条，发送 {sent} 封，失败 {failed} 封，跳过 {skipped} 条"
        return JobResult.partial(message) if failed > 0 else JobResult.ok(message)
    finally:
        _outcome_running = False


def scan_message(db, settings, logger=None) -> str:
    result = scan(db, settings, logger)
    return result.message or ""


def scan_one(db, settings, reminder_id: str, logger=None) -> str:
    global _outcome_running
    if _outcome_running:
        return "扫描正在进行，请稍后"
    _outcome_running = True
    try:
        row = db.get(Reminder, reminder_id)
        if row is None:
            return "提醒不存在"
        if not bool(row.enabled):
            return "提醒已停用"
        service = _mail_service(db, settings)
        outcome, message = _deliver_with_service(db, service, row, _today_local(), _now_local(), logger)
        return message
    finally:
        _outcome_running = False


def _deliver_with_service(db, service, row: Reminder, today: date, current_time, logger) -> tuple[str, str]:
    offsets = offsets_of(row)
    occurrence = due_occurrence(row, today, offsets)
    if occurrence is None:
        return "SKIPPED", "今天不在提醒范围内（事件日期与提前天数未命中）"
    hour, minute = _parse_time(row.remind_at)
    if (current_time.hour, current_time.minute) < (hour, minute):
        return "SKIPPED", f"未到提醒时刻 {hour:02d}:{minute:02d}"
    if _sent_today(row, today):
        return "SKIPPED", "今天已经发送过"
    try:
        result = service.try_send(
            MailMessage(
                subject=f"【提醒】{row.title}",
                html=_build_html(row, occurrence, today, offsets),
            )
        )
        if not result.get("success"):
            row.last_error = str(result.get("error"))
            db.add(row)
            db.flush()
            if logger:
                logger.warning(f"提醒发送失败 id={row.id} title={row.title} error={result.get('error')}")
            return "FAILED", f"发送失败：{result.get('error')}"
        row.last_sent_at = int(time.time() * 1000)
        row.last_error = None
        if normalize_type(row.type) == "":
            row.enabled = False
        db.add(row)
        db.flush()
        return "SENT", "发送成功"
    except Exception as exc:
        row.last_error = str(exc)
        db.add(row)
        db.flush()
        if logger:
            logger.warning(f"提醒发送异常 id={row.id} title={row.title} error={exc}")
        return "FAILED", f"发送异常：{exc}"
