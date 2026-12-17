from __future__ import annotations


from fastapi import APIRouter, Depends, Request
from sqlalchemy import select

from open_admin import (
    DbSession,
    apply_sort,
    get_current_user,
    ok,
    page_params,
    page_payload,
    paginate,
    require_perm,
    write_log,
)
from open_admin.models import uuid7
from jt_workbench.models import Note, NoteFolder
from jt_workbench.services import note as note_service

router = APIRouter(prefix="/note", dependencies=[Depends(get_current_user)])


@router.post("/page")
async def page(request: Request, db: DbSession, _perm=Depends(require_perm("note:read"))):
    params = dict(request.query_params)
    try:
        body = await request.json()
        if isinstance(body, dict):
            params.update(body)
    except Exception:
        pass
    folder_id = (params.get("folderId") or "").strip() if isinstance(params.get("folderId"), str) else params.get("folderId")
    keyword = str(params.get("keyword") or "").strip()

    stmt = select(Note)
    if keyword:
        like = f"%{keyword}%"
        stmt = stmt.where((Note.title.like(like)) | (Note.content.like(like)))
    elif folder_id == "none":
        stmt = stmt.where(Note.folder_id.is_(None))
    elif folder_id:
        stmt = stmt.where(Note.folder_id == str(folder_id))

    stmt = apply_sort(
        stmt,
        request,
        {"updateTime": Note.update_time, "update_time": Note.update_time, "title": Note.title, "id": Note.id},
        ("updateTime", "desc"),
    )
    page_no, size = page_params(request)
    size = min(size, 200) if size else 20
    rows, total = paginate(db, stmt, page_no, size)
    content = [note_service.to_list_item(row) for row in rows]
    return ok(page_payload(content, total, page_no, size))


@router.get("/info/{note_id}")
def info(note_id: str, db: DbSession, _perm=Depends(require_perm("note:read"))):
    data = note_service.info(db, note_id)
    return ok(data) if data is not None else ok(None)


@router.post("/unlock")
async def unlock(request: Request, db: DbSession, _perm=Depends(require_perm("note:read"))):
    payload = await request.json() if request.headers.get("content-type") else {}
    payload = payload if isinstance(payload, dict) else {}
    data = note_service.unlock(db, payload.get("id"), payload.get("password"))
    return ok(data) if data is not None else ok(None)


@router.post("/create")
async def create(request: Request, db: DbSession, _perm=Depends(require_perm("note:edit"))):
    payload = await request.json()
    payload = payload if isinstance(payload, dict) else {}
    saved = note_service.create(db, payload)
    write_log(db, "笔记-创建", f"创建笔记「{saved.get('title') or ''}」", request=request, params=payload)
    return ok(saved)


@router.post("/update")
async def update(request: Request, db: DbSession, _perm=Depends(require_perm("note:edit"))):
    payload = await request.json()
    payload = payload if isinstance(payload, dict) else {}
    saved = note_service.update(db, payload)
    if saved is None:
        return ok(None)
    write_log(db, "笔记-更新", f"更新笔记「{saved.get('title') or ''}」", request=request, params=payload)
    return ok(saved)


@router.post("/delete")
async def delete(request: Request, db: DbSession, _perm=Depends(require_perm("note:edit"))):
    payload = await request.json() if request.headers.get("content-type") else {}
    payload = payload if isinstance(payload, dict) else {}
    note_service.delete(db, payload.get("id"))
    write_log(db, "笔记-删除", f"删除笔记 {payload.get('id') or ''}", request=request, params=payload)
    return ok()


@router.get("/folders")
def folders(db: DbSession, _perm=Depends(require_perm("note:read"))):
    rows = db.execute(select(NoteFolder).order_by(NoteFolder.seq, NoteFolder.name)).scalars().all()
    return ok([note_service.serialize_folder(row) for row in rows])


@router.post("/folders")
async def create_folder(request: Request, db: DbSession, _perm=Depends(require_perm("note:edit"))):
    payload = await request.json()
    payload = payload or {}
    row = NoteFolder(
        id=uuid7(),
        name=payload.get("name"),
        parent_id=payload.get("parentId") or None,
        seq=payload.get("seq"),
    )
    db.add(row)
    db.flush()
    return ok(note_service.serialize_folder(row))


@router.post("/folders/update")
async def update_folder(request: Request, db: DbSession, _perm=Depends(require_perm("note:edit"))):
    payload = await request.json()
    payload = payload or {}
    folder_id = payload.get("id")
    if folder_id:
        row = db.get(NoteFolder, folder_id)
        if row is not None:
            row.name = payload.get("name")
            row.parent_id = payload.get("parentId") or None
            if payload.get("seq") is not None:
                row.seq = payload.get("seq")
            db.flush()
    return ok()


@router.delete("/folders/{folder_id}")
def delete_folder(folder_id: str, db: DbSession, _perm=Depends(require_perm("note:edit"))):
    row = db.get(NoteFolder, folder_id)
    if row is not None:
        db.delete(row)
    return ok()
