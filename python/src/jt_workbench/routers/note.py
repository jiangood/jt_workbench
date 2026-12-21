from __future__ import annotations

import logging
import mimetypes
import threading
import urllib.parse

from fastapi import APIRouter, Depends, File, Form, Request, Response, UploadFile
from sqlalchemy import select

from open_admin import (
    BusinessException,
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
from open_admin.core.tasklog import TaskLogContext, finish_task, start_task
from open_admin.models import uuid7
from jt_workbench.models import Note, NoteFolder, NoteState
from jt_workbench.services import note as note_service
from jt_workbench.services import note_files, note_migration, note_netdisk, object_storage, storage_migration

router = APIRouter(prefix="/note", dependencies=[Depends(get_current_user)])
logger = logging.getLogger(__name__)


def _sync_note_netdisk(settings, db, note_id: str | None) -> None:
    try:
        note_netdisk.sync_note(settings, db, note_id)
    except Exception:
        logger.exception("同步笔记到百度网盘失败：%s", note_id)


def _sync_notes_netdisk(settings, db) -> None:
    try:
        note_netdisk.sync_all(settings, db)
    except Exception:
        logger.exception("同步全部笔记到百度网盘失败")


def _refresh_notes_netdisk(settings, db) -> None:
    try:
        note_netdisk.refresh_if_changed(settings, db)
    except Exception:
        logger.exception("检查/导入网盘笔记更新失败")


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
    _refresh_notes_netdisk(request.app.state.settings, db)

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
def info(request: Request, note_id: str, db: DbSession, _perm=Depends(require_perm("note:read"))):
    _refresh_notes_netdisk(request.app.state.settings, db)
    data = note_service.info(db, note_id)
    return ok(data) if data is not None else ok(None)


@router.post("/unlock")
async def unlock(request: Request, db: DbSession, _perm=Depends(require_perm("note:read"))):
    payload = await request.json() if request.headers.get("content-type") else {}
    payload = payload if isinstance(payload, dict) else {}
    _refresh_notes_netdisk(request.app.state.settings, db)
    data = note_service.unlock(db, payload.get("id"), payload.get("password"))
    return ok(data) if data is not None else ok(None)


@router.post("/upload")
async def upload(
    request: Request,
    db: DbSession,
    file: UploadFile = File(...),
    isPublic: str = Form("false"),
    _perm=Depends(require_perm("note:edit")),
):
    settings = request.app.state.settings
    data = await file.read()
    row = note_files.upload_note_file(
        db,
        settings,
        file.filename,
        data,
        is_image=False,
        is_public=_as_bool(isPublic),
        create_user=getattr(getattr(request.state, "user", None), "id", None),
    )
    return ok({"objectName": row.object_name, "name": row.origin_name})


@router.post("/upload-image")
async def upload_image(
    request: Request,
    db: DbSession,
    file: UploadFile = File(...),
    thumb: UploadFile | None = File(None),
    isPublic: str = Form("true"),
    _perm=Depends(require_perm("note:edit")),
):
    settings = request.app.state.settings
    data = await file.read()
    row = note_files.upload_note_file(
        db,
        settings,
        file.filename,
        data,
        is_image=True,
        is_public=_as_bool(isPublic),
        create_user=getattr(getattr(request.state, "user", None), "id", None),
    )
    return ok(
        {
            "objectName": row.object_name,
            "thumbObjectName": row.object_name,
            "name": row.origin_name,
        }
    )


def _serve_note_file(db, settings, object_name: str, *, download: bool) -> Response:
    name = urllib.parse.unquote(str(object_name or "").strip().lstrip("/"))
    if not name or ".." in name:
        return Response(status_code=404)
    row = note_files.find_row(db, name)
    if row is None or not note_files.is_note_file(db, row):
        return Response(status_code=404)
    try:
        _, data = note_files.read_content(db, settings, name)
    except Exception:
        return Response(status_code=404)
    filename = row.origin_name or name.rsplit("/", 1)[-1]
    mime = row.mime_type or mimetypes.guess_type(filename)[0] or "application/octet-stream"
    kind = "attachment" if download else "inline"
    headers = {
        "Content-Disposition": f"{kind}; filename*=UTF-8''{urllib.parse.quote(filename)}",
        "Cache-Control": "private, max-age=3600",
    }
    return Response(content=data, media_type=mime, headers=headers)


@router.get("/file/{object_name:path}")
def file_inline(
    request: Request,
    db: DbSession,
    object_name: str,
    _perm=Depends(require_perm("note:read")),
):
    return _serve_note_file(db, request.app.state.settings, object_name, download=False)


@router.get("/download/{object_name:path}")
def file_download(
    request: Request,
    db: DbSession,
    object_name: str,
    _perm=Depends(require_perm("note:read")),
):
    return _serve_note_file(db, request.app.state.settings, object_name, download=True)


@router.post("/storage/migrate")
async def migrate_storage(request: Request, db: DbSession, _perm=Depends(require_perm("note:edit"))):
    """把笔记引用的旧存储文件复制到百度网盘并切换存储 key；默认保留旧文件。"""
    settings = request.app.state.settings
    if object_storage.backend_type(settings) != "BAIDU":
        raise BusinessException("请先将「系统参数 → 存储设置 → 默认存储后端」切换为 BAIDU")
    if note_migration.is_migrating():
        raise BusinessException("已有笔记文件迁移任务在执行")
    payload = await request.json() if request.headers.get("content-type") else {}
    payload = payload if isinstance(payload, dict) else {}
    try:
        limit = max(0, int(payload.get("limit") or 0))
    except (TypeError, ValueError) as exc:
        raise BusinessException("limit 参数无效") from exc
    delete_source = bool(payload.get("deleteSource"))
    log_id = uuid7()
    start_task(db, log_id, "note-storage-migrate", "笔记文件迁移到百度网盘", "note:edit")
    db.commit()
    session_factory = request.app.state.session_factory

    def worker():
        with session_factory() as worker_db:
            logger = TaskLogContext(settings, worker_db, log_id)
            def _progress(payload):
                phase = str((payload or {}).get("phase") or "note")
                storage_migration.set_phase(phase, status=str((payload or {}).get("status") or "running"))
                storage_migration.update_phase(phase, **{k: v for k, v in (payload or {}).items() if k != "phase"})
            try:
                storage_migration.start("MANUAL")
                storage_migration.set_phase("note", status="running", message="正在扫描/迁移笔记文件")
                note_migration.migrate_legacy_note_files(
                    settings,
                    worker_db,
                    logger,
                    limit=limit,
                    delete_source=delete_source,
                    progress=_progress,
                )
                finish_task(worker_db, log_id, True)
                worker_db.commit()
                storage_migration.finish("手动笔记迁移结束")
            except Exception as exc:
                try:
                    worker_db.rollback()
                except Exception:
                    pass
                try:
                    finish_task(worker_db, log_id, False, str(exc))
                    worker_db.commit()
                except Exception:
                    pass
                storage_migration.finish("手动笔记迁移失败", error=str(exc))

    threading.Thread(target=worker, name=f"note-migrate-{log_id[:6]}", daemon=True).start()
    return ok({"logId": log_id}, msg="已开始笔记文件迁移，可在后台任务中查看进度")


@router.post("/netdisk/sync")
async def sync_netdisk(request: Request, db: DbSession, _perm=Depends(require_perm("note:edit"))):
    """把所有笔记导出到百度网盘「笔记」目录（Markdown + 索引；可幂等重复执行）。"""
    settings = request.app.state.settings
    if object_storage.backend_type(settings) != "BAIDU":
        raise BusinessException("请先将「系统参数 → 存储设置 → 默认存储后端」切换为 BAIDU")
    result = note_netdisk.sync_all(settings, db)
    write_log(db, "笔记-导出网盘", f"导出笔记到网盘（{result.get('written', 0)} 篇）", request=request)
    return ok(result)


@router.post("/netdisk/import")
async def import_netdisk(request: Request, db: DbSession, _perm=Depends(require_perm("note:edit"))):
    """从百度网盘「笔记」目录索引 + Markdown 文件恢复/更新后端缓存（默认仅 upsert）。"""
    settings = request.app.state.settings
    if object_storage.backend_type(settings) != "BAIDU":
        raise BusinessException("请先将「系统参数 → 存储设置 → 默认存储后端」切换为 BAIDU")
    payload = await request.json() if request.headers.get("content-type") else {}
    payload = payload if isinstance(payload, dict) else {}
    replace = bool(payload.get("replace"))
    result = note_netdisk.import_all(settings, db, replace=replace)
    write_log(db, "笔记-从网盘恢复", f"从网盘恢复笔记（{result.get('notes', 0)} 篇）", request=request, params=payload)
    return ok(result)


@router.post("/create")
async def create(request: Request, db: DbSession, _perm=Depends(require_perm("note:edit"))):
    payload = await request.json()
    payload = payload if isinstance(payload, dict) else {}
    saved = note_service.create(db, payload, request.app.state.settings)
    _sync_note_netdisk(request.app.state.settings, db, saved.get("id"))
    write_log(db, "笔记-创建", f"创建笔记「{saved.get('title') or ''}」", request=request, params=payload)
    return ok(saved)


@router.post("/update")
async def update(request: Request, db: DbSession, _perm=Depends(require_perm("note:edit"))):
    payload = await request.json()
    payload = payload if isinstance(payload, dict) else {}
    saved = note_service.update(db, payload, request.app.state.settings)
    if saved is None:
        return ok(None)
    _sync_note_netdisk(request.app.state.settings, db, saved.get("id"))
    write_log(db, "笔记-更新", f"更新笔记「{saved.get('title') or ''}」", request=request, params=payload)
    return ok(saved)


@router.post("/delete")
async def delete(request: Request, db: DbSession, _perm=Depends(require_perm("note:edit"))):
    payload = await request.json() if request.headers.get("content-type") else {}
    payload = payload if isinstance(payload, dict) else {}
    note_service.delete(db, payload.get("id"))
    _sync_note_netdisk(request.app.state.settings, db, payload.get("id"))
    write_log(db, "笔记-删除", f"笔记移入回收站 {payload.get('id') or ''}", request=request, params=payload)
    return ok()


@router.post("/restore")
async def restore(request: Request, db: DbSession, _perm=Depends(require_perm("note:edit"))):
    payload = await request.json() if request.headers.get("content-type") else {}
    payload = payload if isinstance(payload, dict) else {}
    restored = note_service.restore(db, payload.get("id"))
    if restored is None:
        return ok(None)
    _sync_note_netdisk(request.app.state.settings, db, restored.get("id"))
    write_log(db, "笔记-恢复", f"恢复笔记「{restored.get('title') or ''}」", request=request, params=payload)
    return ok(restored)


@router.post("/purge")
async def purge(request: Request, db: DbSession, _perm=Depends(require_perm("note:edit"))):
    payload = await request.json() if request.headers.get("content-type") else {}
    payload = payload if isinstance(payload, dict) else {}
    note_id = payload.get("id")
    note_service.purge(db, note_id, request.app.state.settings)
    _sync_note_netdisk(request.app.state.settings, db, note_id)
    write_log(db, "笔记-彻底删除", f"彻底删除笔记 {note_id or ''}", request=request, params=payload)
    return ok()


@router.post("/trash/clear")
async def clear_trash(request: Request, db: DbSession, _perm=Depends(require_perm("note:edit"))):
    count = note_service.clear_trash(db, request.app.state.settings)
    _sync_notes_netdisk(request.app.state.settings, db)
    write_log(db, "笔记-清空回收站", f"清空回收站（{count} 篇）", request=request)
    return ok({"count": count})


@router.post("/star")
async def star(request: Request, db: DbSession, _perm=Depends(require_perm("note:edit"))):
    payload = await request.json() if request.headers.get("content-type") else {}
    payload = payload if isinstance(payload, dict) else {}
    starred = payload.get("starred")
    data = note_service.set_star(db, payload.get("id"), None if starred is None else bool(starred))
    if data is not None:
        _sync_note_netdisk(request.app.state.settings, db, data.get("id"))
    return ok(data)


@router.get("/folders")
def folders(request: Request, db: DbSession, _perm=Depends(require_perm("note:read"))):
    _refresh_notes_netdisk(request.app.state.settings, db)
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
    _sync_notes_netdisk(request.app.state.settings, db)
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
            _sync_notes_netdisk(request.app.state.settings, db)
    return ok()


@router.delete("/folders/{folder_id}")
def delete_folder(folder_id: str, request: Request, db: DbSession, _perm=Depends(require_perm("note:edit"))):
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
        _sync_notes_netdisk(request.app.state.settings, db)
    return ok()
