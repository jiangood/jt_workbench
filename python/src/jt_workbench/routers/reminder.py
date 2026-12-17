from __future__ import annotations

from datetime import date

from fastapi import APIRouter, Depends, Request

from open_admin import (
    BusinessException,
    DbSession,
    get_current_user,
    ok,
    page_params,
    require_perm,
    write_log,
)
from open_admin.models import uuid7
from jt_workbench.models import Reminder
from jt_workbench.services import reminder as reminder_service

router = APIRouter(prefix="/reminder", dependencies=[Depends(get_current_user)])


@router.post("/page")
async def page(request: Request, db: DbSession, _perm=Depends(require_perm("reminder:read"))):
    params = dict(request.query_params)
    try:
        body = await request.json()
        if isinstance(body, dict):
            params.update(body)
    except Exception:
        pass
    keyword = params.get("keyword")
    type_filter = params.get("type")
    enabled = params.get("enabled")
    if isinstance(enabled, str):
        enabled = {"true": True, "false": False}.get(enabled.strip().lower())
    elif enabled is not None:
        enabled = bool(enabled)
    page_no, size = page_params(request)
    size = min(size, 200) if size else 20
    scope = params.get("scope")
    data = reminder_service.page_payload_reminders(
        db,
        keyword=str(keyword) if keyword is not None else None,
        type_filter=str(type_filter) if type_filter else None,
        enabled=enabled,
        scope=str(scope) if scope else None,
        page_no=page_no,
        size=size,
    )
    return ok(data)


@router.get("/info/{reminder_id}")
def info(reminder_id: str, db: DbSession, _perm=Depends(require_perm("reminder:read"))):
    row = db.get(Reminder, reminder_id)
    return ok(reminder_service.serialize_reminder(row)) if row is not None else ok(None)


@router.post("/preview")
async def preview(request: Request, _perm=Depends(require_perm("reminder:read"))):
    payload = await request.json()
    payload = payload if isinstance(payload, dict) else {}
    return ok(reminder_service.preview_occurrences(payload))


@router.post("/save")
async def save(request: Request, db: DbSession, _perm=Depends(require_perm("reminder:edit"))):
    payload = await request.json()
    payload = payload if isinstance(payload, dict) else {}
    row = reminder_service.save_reminder(db, payload)
    write_log(db, "提醒-保存", f"保存提醒「{row.title or ''}」", request=request, params=payload)
    return ok(reminder_service.serialize_reminder(row))


@router.post("/create")
async def create(request: Request, db: DbSession, _perm=Depends(require_perm("reminder:edit"))):
    payload = await request.json()
    payload = payload if isinstance(payload, dict) else {}
    row = Reminder(
        id=str(payload.get("id") or uuid7()) if payload.get("id") else uuid7(),
        title=payload.get("title"),
        description=payload.get("description"),
        type=payload.get("type"),
        lunar=bool(payload.get("lunar")) if payload.get("lunar") is not None else None,
        lunar_month=payload.get("lunarMonth"),
        lunar_day=payload.get("lunarDay"),
        lunar_leap=payload.get("lunarLeap"),
        remind_offsets=payload.get("remindOffsets"),
        remind_offsets_json=payload.get("remindOffsetsJson"),
        remind_at=payload.get("remindAt"),
        event_date=reminder_service._parse_date(payload.get("eventDate")),
        enabled=payload.get("enabled"),
    )
    if row.event_date is None and payload.get("eventDate") is not None:
        raise BusinessException("日期格式不正确")
    db.add(row)
    db.flush()
    return ok(reminder_service.serialize_reminder(row))


@router.post("/update")
async def update(request: Request, db: DbSession, _perm=Depends(require_perm("reminder:edit"))):
    payload = await request.json()
    payload = payload if isinstance(payload, dict) else {}
    row = db.get(Reminder, str(payload.get("id"))) if payload.get("id") else None
    if row is not None:
        if payload.get("title") is not None:
            row.title = payload.get("title")
        if payload.get("description") is not None:
            row.description = payload.get("description")
        if payload.get("type") is not None:
            row.type = payload.get("type")
        if payload.get("lunar") is not None:
            row.lunar = bool(payload.get("lunar"))
        row.lunar_month = payload.get("lunarMonth")
        row.lunar_day = payload.get("lunarDay")
        row.lunar_leap = payload.get("lunarLeap")
        if payload.get("remindOffsets") is not None:
            row.remind_offsets = payload.get("remindOffsets")
        if payload.get("remindOffsetsJson") is not None:
            row.remind_offsets_json = payload.get("remindOffsetsJson")
        if payload.get("remindAt") is not None:
            row.remind_at = payload.get("remindAt")
        if payload.get("eventDate") is not None:
            row.event_date = reminder_service._parse_date(payload.get("eventDate"))
        if payload.get("enabled") is not None:
            row.enabled = bool(payload.get("enabled"))
        db.flush()
    return ok()


@router.post("/toggle")
async def toggle(request: Request, db: DbSession, _perm=Depends(require_perm("reminder:edit"))):
    payload = await request.json()
    payload = payload if isinstance(payload, dict) else {}
    row = db.get(Reminder, str(payload.get("id"))) if payload.get("id") else None
    if row is None:
        raise BusinessException("提醒不存在")
    requested = payload.get("enabled")
    row.enabled = (not bool(row.enabled)) if requested is None else bool(requested)
    db.flush()
    return ok()


@router.post("/delete")
async def delete(request: Request, db: DbSession, _perm=Depends(require_perm("reminder:edit"))):
    payload = await request.json() if request.headers.get("content-type") else {}
    payload = payload if isinstance(payload, dict) else {}
    if payload.get("id"):
        row = db.get(Reminder, str(payload.get("id")))
        if row is not None:
            db.delete(row)
            db.flush()
    return ok()


@router.get("/meta")
def meta(request: Request, db: DbSession, _perm=Depends(require_perm("reminder:read"))):
    settings = request.app.state.settings
    return ok(
        {
            "mailConfigured": reminder_service.is_mail_configured(db, settings),
            "today": date.today().isoformat(),
        }
    )


@router.post("/test-mail")
def test_mail(request: Request, db: DbSession, _perm=Depends(require_perm("reminder:edit"))):
    settings = request.app.state.settings
    success, message = reminder_service.send_test_mail(db, settings)
    if not success:
        raise BusinessException(message)
    return ok(message)


@router.post("/scan")
def scan(request: Request, db: DbSession, _perm=Depends(require_perm("reminder:edit"))):
    settings = request.app.state.settings
    message = reminder_service.scan_message(db, settings)
    write_log(db, "提醒-扫描", message, request=request)
    return ok(message)


@router.post("/{reminder_id}/scan")
def scan_one(reminder_id: str, request: Request, db: DbSession, _perm=Depends(require_perm("reminder:edit"))):
    settings = request.app.state.settings
    message = reminder_service.scan_one(db, settings, reminder_id)
    write_log(db, "提醒-单条扫描", f"{reminder_id}: {message}", request=request)
    return ok(message)
