from __future__ import annotations

from datetime import date

from fastapi import APIRouter, Depends, Request
from sqlalchemy import func, or_, select

from open_admin import (
    BusinessException,
    DbSession,
    get_current_user,
    ok,
    page_params,
    page_payload,
    require_perm,
)
from open_admin.core.utils import now
from open_admin.models import uuid7
from jt_workbench.models import ShortTrade
from jt_workbench.services import shortterm as service

router = APIRouter(prefix="/short", dependencies=[Depends(get_current_user)])


def _parse_date(value: str | None) -> date:
    try:
        return date.fromisoformat(value or "")
    except ValueError as exc:
        raise BusinessException("日期格式应为 yyyy-MM-dd") from exc


@router.post("/page")
async def page(request: Request, db: DbSession, _perm=Depends(require_perm("short:read"))):
    params = dict(request.query_params)
    try:
        body = await request.json()
        if isinstance(body, dict):
            params.update(body)
    except Exception:
        pass
    status = str(params.get("status") or "").strip()
    keyword = str(params.get("keyword") or "").strip().lower()
    stmt = select(ShortTrade)
    if status:
        stmt = stmt.where(ShortTrade.status == status)
    if keyword:
        like = f"%{keyword}%"
        stmt = stmt.where(or_(ShortTrade.code.like(like), ShortTrade.name.like(like)))
    stmt = stmt.order_by(ShortTrade.signal_date.desc(), ShortTrade.create_time.desc())
    page_no, size = page_params(request)
    if "size" not in request.query_params:
        size = 50
    total = db.scalar(select(func.count()).select_from(stmt.order_by(None).subquery())) or 0
    rows = db.execute(stmt.offset((page_no - 1) * size).limit(size)).scalars().all()
    return ok(page_payload([service.serialize_trade(row) for row in rows], int(total), page_no, size))


@router.get("/stats")
def stats(db: DbSession, _perm=Depends(require_perm("short:read"))):
    counts = {"WATCHING": 0, "DROPPED": 0}
    for row in db.execute(select(ShortTrade)).scalars().all():
        status = row.status if row.status in counts else "WATCHING"
        counts[status] = counts.get(status, 0) + 1
    return ok(counts)


@router.get("/quote")
def quote(codes: str | None = None, _perm=Depends(require_perm("short:read"))):
    values = [] if not codes or not codes.strip() else [part.strip() for part in codes.split(",")]
    return ok({"quotes": service.short_quotes(values)})


@router.get("/signals")
def signals(db: DbSession, _perm=Depends(require_perm("short:read"))):
    return ok(service.signals(db))


@router.post("/lookup")
def lookup_endpoint(request: Request, db: DbSession, _perm=Depends(require_perm("short:read"))):
    date_value = request.query_params.get("date")
    day = _parse_date(date_value)
    if day > service._today():
        raise BusinessException("不能倒查未来日期")
    try:
        rows = service.lookup_dates(db, day)
    except BusinessException:
        raise
    except Exception as exc:
        raise BusinessException(f"倒查失败：{exc}") from exc
    return ok({"date": day.isoformat(), "rows": rows})


@router.post("/lookup-stock")
def lookup_stock(request: Request, code: str = "", date: str = "", _perm=Depends(require_perm("short:read"))):
    day = _parse_date(date)
    if day > service._today():
        raise BusinessException("不能倒查未来日期")
    try:
        row = service.lookup_stock(code, day)
        return ok({"code": code, "date": day.isoformat(), "row": row})
    except ValueError as exc:
        raise BusinessException(str(exc)) from exc
    except Exception as exc:
        raise BusinessException(f"倒查失败：{exc}") from exc


@router.get("/kline-batch")
def kline_batch(codes: str | None = None, days: int = 40, _perm=Depends(require_perm("short:read"))):
    values = [] if not codes or not codes.strip() else [part.strip() for part in codes.split(",") if part.strip()]
    return ok(service.kline_batch(values, days))


@router.get("/calendar")
def calendar(days: int = 90, _perm=Depends(require_perm("short:read"))):
    return ok(service.trading_days(max(10, min(days, 300))))


@router.get("/kline")
def kline(code: str, days: int = 120, _perm=Depends(require_perm("short:read"))):
    try:
        return ok(service.kline(code, days))
    except ValueError as exc:
        raise BusinessException(str(exc)) from exc
    except Exception as exc:
        raise BusinessException(f"行情获取失败：{exc}") from exc


@router.post("/expire")
def expire(db: DbSession, _perm=Depends(require_perm("short:manage"))):
    return ok({"expired": service.expire_stale(db)})


@router.post("/backtest-full")
def backtest_full(
    request: Request,
    from_date: str = "",
    to_date: str = "",
    limit: int = 0,
    codes: str | None = None,
    strict: bool = False,
    variant: str | None = None,
    _perm=Depends(require_perm("short:read")),
):
    # 参数别名由 query params 显式读取
    params = request.query_params
    start_raw = from_date or params.get("from")
    end_raw = to_date or params.get("to")
    try:
        start = _parse_date(start_raw)
        end = _parse_date(end_raw)
        if start > end:
            raise BusinessException("开始日期不能晚于结束日期")
        if end > service._today():
            raise BusinessException("结束日期不能是未来")
        code_list = (
            []
            if not codes or not codes.strip()
            else [part.strip() for part in codes.split(",") if part.strip()]
        )
        state = service.start_full_backtest(
            request.app.state.session_factory, start, end, limit, code_list
        )
        return ok(state)
    except BusinessException:
        raise
    except Exception as exc:
        raise BusinessException(f"回测失败：{exc}") from exc


@router.get("/backtest-full-status")
def backtest_full_status(_perm=Depends(require_perm("short:read"))):
    return ok(service.full_backtest_status())


@router.post("/backtest")
def backtest(request: Request, from_date: str = "", to_date: str = "", _perm=Depends(require_perm("short:read"))):
    params = request.query_params
    start_raw = from_date or params.get("from")
    end_raw = to_date or params.get("to")
    try:
        start = _parse_date(start_raw)
        end = _parse_date(end_raw)
        if start > end:
            raise BusinessException("开始日期不能晚于结束日期")
        if end > service._today():
            raise BusinessException("结束日期不能是未来")
        if (end - start).days > 180:
            raise BusinessException("回测区间最长 180 天")
        return ok(service.start_backtest(request.app.state.session_factory, start, end))
    except BusinessException:
        raise
    except Exception as exc:
        raise BusinessException(f"回测失败：{exc}") from exc


@router.get("/backtest-status")
def backtest_status(_perm=Depends(require_perm("short:read"))):
    return ok(service.backtest_status())


@router.post("/scan")
def scan(request: Request, _perm=Depends(require_perm("short:manage"))):
    return ok(service.start_scan_async(request.app.state.session_factory))


@router.get("/scan-status")
def scan_status(_perm=Depends(require_perm("short:read"))):
    return ok(service.scan_status())


@router.post("/create")
async def create(request: Request, db: DbSession, _perm=Depends(require_perm("short:manage"))):
    payload = await request.json()
    payload = payload if isinstance(payload, dict) else {}
    current = now()
    row = ShortTrade(
        id=uuid7(),
        code=payload.get("code"),
        name=payload.get("name"),
        signal_date=payload.get("signalDate"),
        limit_price=payload.get("limitPrice"),
        start_price=payload.get("startPrice"),
        prev_low=payload.get("prevLow"),
        status=payload.get("status") or "WATCHING",
        source=payload.get("source") or "MANUAL",
        note=payload.get("note"),
        create_time=current,
        update_time=current,
    )
    db.add(row)
    db.flush()
    return ok(service.serialize_trade(row))


@router.post("/update")
async def update(request: Request, db: DbSession, _perm=Depends(require_perm("short:manage"))):
    payload = await request.json()
    payload = payload if isinstance(payload, dict) else {}
    row = db.get(ShortTrade, str(payload.get("id"))) if payload.get("id") else None
    if row is not None:
        for key, attr in (
            ("code", "code"),
            ("name", "name"),
            ("signalDate", "signal_date"),
            ("limitPrice", "limit_price"),
            ("startPrice", "start_price"),
            ("prevLow", "prev_low"),
            ("status", "status"),
            ("source", "source"),
            ("note", "note"),
        ):
            if key in payload:
                setattr(row, attr, payload.get(key))
        row.update_time = now()
        db.flush()
    return ok()


@router.post("/delete")
async def delete(request: Request, db: DbSession, _perm=Depends(require_perm("short:manage"))):
    payload = await request.json() if request.headers.get("content-type") else {}
    payload = payload if isinstance(payload, dict) else {}
    row_id = payload.get("id")
    if not row_id:
        raise BusinessException("参数错误")
    row = db.get(ShortTrade, str(row_id))
    if row is not None:
        db.delete(row)
        db.flush()
    return ok()
