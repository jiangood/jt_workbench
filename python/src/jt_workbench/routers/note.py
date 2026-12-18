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
from jt_workbench.models import Note, NoteFolder, NoteState
from jt_workbench.services import note as note_service

router = APIRouter(prefix="/note", dependencies=[Depends(get_current_user)])


def _as_bool(value) -> bool:
    if isinstance(value, bool):
        return value
    return str(value or "").strip().lower() in ("1", "true", "yes", "on")


@router.post("/page")
async def page(request: Request, db: DbSession, _perm=Depends(require_perm("note:read"))):
    params = dict(request.query_params)
    try:
        body = await request.json()
        if isinstance(body, dict):
            params.update(body)
    except Exception:
        pass
    folder_id = str(params.get("folderId") or "").strip()
    keyword = str(params.get("keyword") or "").strip()
    only_starred = _as_bool(params.get("starred"))
    only_trash = _as_bool(params.get("trash"))

    stmt = select(Note).outerjoin(NoteState, NoteState.note_id == Note.id)
    if only_trash:
        stmt = stmt.where(NoteState.deleted_at.is_not(None))
    else:
        stmt = stmt.where(NoteState.deleted_at.is_(None))
    if keyword:
        like = f"%{keyword}%"
        stmt = stmt.where((Note.title.like(like)) | (Note.content.like(like)))
    if folder_id == "none":
        stmt = stmt.where(Note.folder_id.is_(None))
    elif folder_id:
        stmt = stmt.where(Note.folder_id == folder_id)
    if only_starred:
        stmt = stmt.where(NoteState.starred.is_(True))

    default_sort = ("deletedAt", "desc") if only_trash else ("updateTime", "desc")
    stmt = apply_sort(
        stmt,
        request,
        {
            "updateTime": Note.update_time,
            "update_time": Note.update_time,
            "deletedAt": NoteState.deleted_at,
            "title": Note.title,
            "id": Note.id,
        },
        default_sort,
    )
    page_no, size = page_params(request)
    size = min(size, 200) if size else 20
    rows, total = paginate(db, stmt, page_no, size)
    ids = [row.id for row in rows]
    states: dict[str, NoteState] = {}
    if ids:
        state_rows = db.execute(select(NoteState).where(NoteState.note_id.in_(ids))).scalars().all()
        states = {state.note_id: state for state in state_rows}
    content = [note_service.to_list_item(row, states.get(row.id)) for row in rows]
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
    write_log(db, "笔记-删除", f"笔记移入回收站 {payload.get('id') or ''}", request=request, params=payload)
    return ok()


@router.post("/restore")
async def restore(request: Request, db: DbSession, _perm=Depends(require_perm("note:edit"))):
    payload = await request.json() if request.headers.get("content-type") else {}
    payload = payload if isinstance(payload, dict) else {}
    restored = note_service.restore(db, payload.get("id"))
    if restored is None:
        return ok(None)
    write_log(db, "笔记-恢复", f"恢复笔记「{restored.get('title') or ''}」", request=request, params=payload)
    return ok(restored)


@router.post("/purge")
async def purge(request: Request, db: DbSession, _perm=Depends(require_perm("note:edit"))):
    payload = await request.json() if request.headers.get("content-type") else {}
    payload = payload if isinstance(payload, dict) else {}
    note_id = payload.get("id")
    note_service.purge(db, note_id)
    write_log(db, "笔记-彻底删除", f"彻底删除笔记 {note_id or ''}", request=request, params=payload)
    return ok()


@router.post("/trash/clear")
async def clear_trash(request: Request, db: DbSession, _perm=Depends(require_perm("note:edit"))):
    count = note_service.clear_trash(db)
    write_log(db, "笔记-清空回收站", f"清空回收站（{count} 篇）", request=request)
    return ok({"count": count})


@router.post("/star")
async def star(request: Request, db: DbSession, _perm=Depends(require_perm("note:edit"))):
    payload = await request.json() if request.headers.get("content-type") else {}
    payload = payload if isinstance(payload, dict) else {}
    starred = payload.get("starred")
    data = note_service.set_star(db, payload.get("id"), None if starred is None else bool(starred))
    return ok(data)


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
        # 目录下的笔记变为未分类，子目录提升为根目录
        notes = db.execute(select(Note).where(Note.folder_id == folder_id)).scalars().all()
        for note in notes:
            note.folder_id = None
        children = db.execute(select(NoteFolder).where(NoteFolder.parent_id == folder_id)).scalars().all()
        for child in children:
            child.parent_id = None
        db.delete(row)
        db.flush()
    return ok()
