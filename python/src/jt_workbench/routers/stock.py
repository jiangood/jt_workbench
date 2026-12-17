from __future__ import annotations

from datetime import date
from urllib.parse import quote as url_quote

from fastapi import APIRouter, Depends, Request, Response
from sqlalchemy import select

from open_admin import (
    DbSession,
    get_current_user,
    ok,
    page_params,
    page_payload,
    require_perm,
    write_log,
)
from open_admin.models import uuid7
from open_admin.core.utils import now
from jt_workbench.models import StockWatch
from jt_workbench.services import stock as stock_service

router = APIRouter(prefix="/stock", dependencies=[Depends(get_current_user)])


@router.post("/page")
async def page(request: Request, db: DbSession, _perm=Depends(require_perm("stock:read"))):
    params = dict(request.query_params)
    try:
        body = await request.json()
        if isinstance(body, dict):
            params.update(body)
    except Exception:
        pass
    tag = params.get("tag")
    rows = db.execute(select(StockWatch)).scalars().all()
    if tag and str(tag).strip():
        rows = [row for row in rows if stock_service.has_tag(row.tag, str(tag))]
    rows = sorted(rows, key=lambda r: (r.code is None, r.code or ""))
    # 支持按 sort 字段简单排序
    sort = str(params.get("sort") or "").strip()
    if sort:
        field, _, direction = sort.partition(",")
        mapping = {
            "code": lambda r: (r.code is None, r.code or ""),
            "name": lambda r: (r.name is None, r.name or ""),
            "createTime": lambda r: r.create_time or 0,
        }
        key_fn = mapping.get(field)
        if key_fn is not None:
            rows.sort(key=key_fn, reverse=(direction.strip().lower() == "desc"))
    page_no, size = page_params(request)
    size = min(size, 200) if size else 20
    total = len(rows)
    start = min((page_no - 1) * size, total)
    content = [stock_service.serialize_stock(row) for row in rows[start:start + size]]
    return ok(page_payload(content, total, page_no, size))


@router.get("/list")
def list_stocks(db: DbSession, _perm=Depends(require_perm("stock:read"))):
    rows = db.execute(select(StockWatch)).scalars().all()
    rows = sorted(rows, key=lambda r: (r.code is None, r.code or ""))
    return ok([stock_service.serialize_stock(row) for row in rows])


@router.get("/export")
def export(request: Request, db: DbSession, tag: str | None = None, keyword: str | None = None,
           _perm=Depends(require_perm("stock:read"))):
    rows = db.execute(select(StockWatch)).scalars().all()
    content = stock_service.build_export(list(rows), tag=tag, keyword=keyword)
    file_name = f"鱼池-{date.today().isoformat()}.xlsx"
    encoded = url_quote(file_name)
    return Response(
        content=content,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f"attachment; filename*=UTF-8''{encoded}"},
    )


@router.get("/info/{code}")
def info(code: str, db: DbSession, _perm=Depends(require_perm("stock:read"))):
    row = db.execute(select(StockWatch).where(StockWatch.code == code)).scalars().first()
    return ok(stock_service.serialize_stock(row)) if row is not None else ok(None)


@router.post("/create")
async def create(request: Request, db: DbSession, _perm=Depends(require_perm("stock:manage"))):
    payload = await request.json()
    values = stock_service.normalize_payload(payload if isinstance(payload, dict) else {}, creating=True)
    current = now()
    row = StockWatch(
        id=uuid7(),
        code=values.get("code"),
        name=values.get("name"),
        tag=values.get("tag"),
        controlling_shareholder=values.get("controllingShareholder"),
        actual_controller=values.get("actualController"),
        entry_price=values.get("entryPrice"),
        heavy_price=values.get("heavyPrice"),
        tp1=values.get("tp1"),
        tp2=values.get("tp2"),
        year_init=values.get("yearInit"),
        dividend_yield=values.get("dividendYield"),
        prev_chg=values.get("prevChg"),
        upd_date=values.get("updDate"),
        enabled=bool(values.get("enabled", True)),
        create_time=current,
        update_time=current,
    )
    db.add(row)
    db.flush()
    write_log(db, "鱼池-创建", f"新增自选股 {row.name or ''} {row.code or ''}", request=request, params=values)
    return ok(stock_service.serialize_stock(row))


@router.post("/update")
async def update(request: Request, db: DbSession, _perm=Depends(require_perm("stock:manage"))):
    payload = await request.json()
    payload = payload if isinstance(payload, dict) else {}
    row_id = payload.get("id")
    if row_id:
        row = db.get(StockWatch, str(row_id))
        if row is not None:
            values = stock_service.normalize_payload(payload)
            row.code = values.get("code")
            row.name = values.get("name")
            row.tag = values.get("tag")
            row.controlling_shareholder = values.get("controllingShareholder")
            row.actual_controller = values.get("actualController")
            row.entry_price = values.get("entryPrice")
            row.heavy_price = values.get("heavyPrice")
            row.tp1 = values.get("tp1")
            row.tp2 = values.get("tp2")
            row.year_init = values.get("yearInit")
            row.dividend_yield = values.get("dividendYield")
            row.prev_chg = values.get("prevChg")
            row.upd_date = values.get("updDate")
            row.enabled = bool(values.get("enabled", True))
            row.update_time = now()
            db.flush()
            write_log(db, "鱼池-更新", f"更新自选股 {row.name or ''} {row.code or ''}", request=request, params=values)
    return ok()


@router.post("/delete")
async def delete(request: Request, db: DbSession, _perm=Depends(require_perm("stock:manage"))):
    payload = await request.json() if request.headers.get("content-type") else {}
    payload = payload if isinstance(payload, dict) else {}
    if payload.get("id"):
        row = db.get(StockWatch, str(payload.get("id")))
        if row is not None:
            db.delete(row)
            db.flush()
            write_log(db, "鱼池-删除", f"删除自选股 {row.name or ''} {row.code or ''}", request=request, params=payload)
    return ok()


@router.get("/options")
def options(db: DbSession, _perm=Depends(require_perm("stock:read"))):
    rows = db.execute(select(StockWatch)).scalars().all()
    tags: set[str] = set()
    for row in rows:
        tags.update(stock_service.split_tags(row.tag))
    return ok(sorted(tags))


@router.get("/quote")
def quote(db: DbSession, _perm=Depends(require_perm("stock:read"))):
    rows = db.execute(select(StockWatch)).scalars().all()
    return ok({"quotes": stock_service.fetch_quotes(list(rows))})


@router.get("/vix")
def vix(_perm=Depends(require_perm("stock:read"))):
    return ok(stock_service.fetch_vix())
