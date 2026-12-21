from __future__ import annotations

import threading
import urllib.parse

from fastapi import APIRouter, Depends, Query, Request, Response
from sqlalchemy import func, or_, select
from sqlalchemy.orm import aliased

from open_admin import BusinessException, DbSession, get_current_user, ok, page_params, page_payload, require_perm
from open_admin.core.logs import FileLogger
from open_admin.core.tasklog import TaskLogContext, finish_task, start_task
from open_admin.models import uuid7
from open_admin.core.utils import now
from jt_workbench.models import (
    ZsxqColumn,
    ZsxqComment,
    ZsxqFile,
    ZsxqGroup,
    ZsxqTopic,
)
from jt_workbench.services import object_storage
from jt_workbench.services import zsxq as service
from jt_workbench.services import zsxq_epub
from jt_workbench.services import zsxq_migration
from jt_workbench.services import zsxq_netdisk
from jt_workbench.services import storage_migration
from jt_workbench.util import audit_fields, dt

router = APIRouter(prefix="/zsxq", dependencies=[Depends(get_current_user)])


def _serialize_group(row: ZsxqGroup) -> dict:
    data = audit_fields(row)
    data.update(
        {
            "name": row.name,
            "introduction": row.introduction,
            "ownerId": row.owner_id,
            "owner": row.owner,
            "logo": row.logo,
            "memberCount": row.member_count,
            "enabled": row.enabled,
        }
    )
    return data


def _serialize_column(row: ZsxqColumn) -> dict:
    data = audit_fields(row)
    data.update(
        {
            "columnId": row.column_id,
            "groupId": row.group_id,
            "name": row.name,
            "description": row.description,
            "coverUrl": row.cover_url,
            "topicsCount": row.topics_count,
            "syncCursor": row.sync_cursor,
            "lastSyncAt": row.last_sync_at,
        }
    )
    return data


def _serialize_topic(row: ZsxqTopic) -> dict:
    data = audit_fields(row)
    data.update(
        {
            "digest": row.digest,
            "author": row.author,
            "authorId": row.author_id,
            "lastCommentTime": row.last_comment_time,
            "commentCount": row.comment_count,
            "hasOwnerComment": bool(row.has_owner_comment),
            "commentSyncedAt": row.comment_synced_at,
            "attach": row.attach,
            "images": row.images,
            "imageSyncedAt": row.image_synced_at,
            "imageFailCount": row.image_fail_count,
            "fileSyncedAt": row.file_synced_at,
            "fileFailCount": row.file_fail_count,
            "cover": row.cover,
            "visible": row.visible,
            "topicId": row.topic_id,
            "topicUid": row.topic_uid,
            "digested": row.digested,
            "groupId": row.group_id,
            "columnId": row.column_id,
            "articleTitle": row.article_title,
            "articleUrl": row.article_url,
            "articleContent": row.article_content,
            "articleSyncedAt": row.article_synced_at,
            "articleFailCount": row.article_fail_count,
            "sourceCreateTime": row.source_create_time,
            "likesCount": row.likes_count,
            "type": row.type,
            "answered": row.answered,
            "questionee": row.questionee,
            "questioneeId": row.questionee_id,
            "questionText": row.question_text,
            "answerOwner": row.answer_owner,
            "answerOwnerId": row.answer_owner_id,
            "answerText": row.answer_text,
        }
    )
    return data


def _topic_filter_query(
    db,
    *,
    keyword: str | None,
    column_id: str | None,
    owner_only: bool,
):
    stmt = select(ZsxqTopic)
    if keyword:
        like = f"%{keyword}%"
        stmt = stmt.where(
            or_(
                ZsxqTopic.digest.like(like),
                ZsxqTopic.article_title.like(like),
                ZsxqTopic.article_content.like(like),
            )
        )
    if column_id:
        stmt = stmt.where(ZsxqTopic.column_id == column_id)
    else:
        stmt = stmt.where(or_(ZsxqTopic.column_id.is_(None), ZsxqTopic.column_id == ""))
    stmt = stmt.where(or_(ZsxqTopic.visible.is_(None), ZsxqTopic.visible.is_(True)))
    if owner_only:
        group = aliased(ZsxqGroup)
        stmt = stmt.outerjoin(group, group.id == ZsxqTopic.group_id).where(
            or_(
                ZsxqTopic.author_id == group.owner_id,
                ZsxqTopic.author == group.owner,
                ZsxqTopic.has_owner_comment.is_(True),
            )
        )
    return stmt


def _parse_bool(value) -> bool:
    if isinstance(value, bool):
        return value
    return str(value or "").strip().lower() in ("true", "1")


@router.post("/page")
async def page(request: Request, db: DbSession, _perm=Depends(require_perm("zsxq:read"))):
    params = dict(request.query_params)
    try:
        body = await request.json()
        if isinstance(body, dict):
            params.update(body)
    except Exception:
        pass
    keyword = str(params.get("keyword") or "").strip() or None
    column_id = str(params.get("columnId") or "").strip() or None
    owner_only = _parse_bool(params.get("ownerOnly"))
    sort = str(params.get("sort") or "").strip()
    direction = str(params.get("direction") or "").strip().lower()
    column_map = {
        "sourceCreateTime": ZsxqTopic.source_create_time,
        "lastCommentTime": ZsxqTopic.last_comment_time,
    }
    sort_col = column_map.get(sort, ZsxqTopic.source_create_time)
    stmt = _topic_filter_query(db, keyword=keyword, column_id=column_id, owner_only=owner_only)
    stmt = stmt.order_by(sort_col.asc() if direction == "asc" else sort_col.desc())
    page_no, size = page_params(request)
    if "size" not in request.query_params:
        size = 20
    total = db.scalar(select(func.count()).select_from(stmt.order_by(None).subquery())) or 0
    rows = db.execute(stmt.offset((page_no - 1) * size).limit(size)).scalars().all()
    return ok(page_payload([_serialize_topic(row) for row in rows], int(total), page_no, size))


@router.get("/column/{column_id}")
def column(column_id: str, db: DbSession, _perm=Depends(require_perm("zsxq:read"))):
    row = db.execute(select(ZsxqColumn).where(ZsxqColumn.column_id == column_id)).scalars().first()
    if row is None:
        return ok(None)
    data = {
        "id": row.id,
        "columnId": row.column_id,
        "groupId": row.group_id,
        "name": row.name,
        "description": row.description,
        "coverUrl": row.cover_url,
        "topicsCount": row.topics_count,
    }
    group = db.get(ZsxqGroup, row.group_id) if row.group_id else None
    if group is not None:
        data["groupName"] = group.name
        data["groupOwner"] = group.owner
    return ok(data)


@router.get("/column/{column_id}/toc")
def column_toc(column_id: str, db: DbSession, _perm=Depends(require_perm("zsxq:read"))):
    if not column_id or not column_id.strip():
        return ok([])
    column_row = db.execute(select(ZsxqColumn).where(ZsxqColumn.column_id == column_id)).scalars().first()
    if column_row is None:
        return ok([])
    rows = db.execute(
        select(ZsxqTopic)
        .where(
            ZsxqTopic.column_id == column_id,
            or_(ZsxqTopic.visible.is_(None), ZsxqTopic.visible.is_(True)),
        )
        .order_by(ZsxqTopic.source_create_time.asc(), ZsxqTopic.id.asc())
    ).scalars().all()
    return ok(
        [
            {"id": row.id, "title": row.article_title, "sourceCreateTime": row.source_create_time}
            for row in rows
        ]
    )


@router.get("/info/{topic_id}")
def info(topic_id: str, db: DbSession, _perm=Depends(require_perm("zsxq:read"))):
    row = db.get(ZsxqTopic, topic_id)
    return ok(_serialize_topic(row)) if row is not None else ok(None)


@router.post("/topic/delete")
async def topic_delete(request: Request, db: DbSession, _perm=Depends(require_perm("zsxq:manage"))):
    payload = await request.json() if request.headers.get("content-type") else {}
    payload = payload if isinstance(payload, dict) else {}
    topic_id = str(payload.get("id") or "").strip()
    if not topic_id:
        raise BusinessException("参数错误")
    row = db.get(ZsxqTopic, topic_id)
    if row is None:
        raise BusinessException("帖子不存在")
    row.visible = False
    row.update_time = now()
    db.flush()
    try:
        if row.group_id:
            zsxq_epub.regenerate_group_epub(request.app.state.settings, db, row.group_id)
    except Exception:
        pass
    try:
        if row.group_id:
            zsxq_netdisk.export_topics(
                request.app.state.settings,
                db,
                group_ids=[row.group_id],
                message=f"话题已隐藏 {row.topic_id or row.id}",
            )
    except Exception:
        pass
    return ok({"id": row.id, "visible": False})


def _parse_topic_ids(values) -> list[str]:
    result: list[str] = []
    for raw in values or []:
        for part in str(raw).split(","):
            value = part.strip()
            if value and value not in result:
                result.append(value)
    return result


@router.get("/comments")
def comments(
    db: DbSession,
    topicIds: list[str] | None = Query(default=None),
    _perm=Depends(require_perm("zsxq:read")),
):
    ids = _parse_topic_ids(topicIds)
    result: dict[str, list[dict]] = {}
    if not ids:
        return ok(result)
    groups = {g.id: g.owner for g in db.execute(select(ZsxqGroup)).scalars().all()}
    for topic_id in ids:
        try:
            rows = db.execute(
                select(ZsxqComment)
                .where(ZsxqComment.topic_id == topic_id)
                .order_by(
                    ZsxqComment.source_create_time.asc(),
                    ZsxqComment.create_time.asc(),
                    ZsxqComment.id.asc(),
                )
                .limit(500)
            ).scalars().all()
            items = []
            for row in rows:
                owner_name = groups.get(row.group_id)
                items.append(
                    {
                        "id": row.comment_id or "",
                        "parent": row.parent_comment_id or "",
                        "replyTo": row.reply_to or "",
                        "author": row.author or "",
                        "text": row.text or "",
                        "images": service.parse_keys(row.images),
                        "time": row.source_create_time or dt(row.create_time) or "",
                        "owner": bool(owner_name and row.author == owner_name),
                    }
                )
            result[topic_id] = items
        except Exception:
            result[topic_id] = []
    return ok(result)


@router.get("/files")
def files(
    db: DbSession,
    topicIds: list[str] | None = Query(default=None),
    _perm=Depends(require_perm("zsxq:read")),
):
    ids = _parse_topic_ids(topicIds)
    result: dict[str, list[dict]] = {}
    if not ids:
        return ok(result)
    rows = db.execute(select(ZsxqFile).where(ZsxqFile.topic_id.in_(ids))).scalars().all()
    for row in rows:
        result.setdefault(row.topic_id or "", []).append(
            {
                "fileId": row.file_id,
                "name": row.name,
                "size": row.file_size,
                "contentType": row.content_type,
                "stored": bool(row.s3_key and str(row.s3_key).strip()),
            }
        )
    return ok(result)


@router.get("/file")
def download_file(
    request: Request,
    db: DbSession,
    topicId: str = "",
    fileId: str = "",
    _perm=Depends(require_perm("zsxq:read")),
):
    settings = request.app.state.settings
    if not topicId.strip() or not fileId.strip():
        return Response(status_code=404)
    row = db.execute(select(ZsxqFile).where(ZsxqFile.file_id == fileId.strip())).scalars().first()
    if row is None or (row.topic_id or "").strip() != topicId.strip():
        return Response(status_code=404)
    try:
        from open_admin.core.config_specs import ConfigService

        stored = service.ensure_file_stored(db, settings, ConfigService(db, settings), row)
        data = object_storage.read_object(settings, stored.s3_key)
        filename = service.safe_file_name(stored.name, stored.file_id)
        headers = {
            "Content-Disposition": f"attachment; filename*=UTF-8''{urllib.parse.quote(filename)}",
            "Cache-Control": "private, max-age=31536000, immutable",
        }
        if stored.file_size and stored.file_size > 0:
            headers["Content-Length"] = str(stored.file_size)
        return Response(
            content=data,
            media_type=stored.content_type or service.guess_content_type(filename),
            headers=headers,
        )
    except Exception:
        return Response(status_code=502)


@router.get("/stats")
def stats(
    db: DbSession,
    keyword: str | None = None,
    columnId: str | None = None,
    ownerOnly: bool = False,
    _perm=Depends(require_perm("zsxq:read")),
):
    kw = (keyword or "").strip() or None
    col = (columnId or "").strip() or None
    stmt = _topic_filter_query(db, keyword=kw, column_id=col, owner_only=ownerOnly)
    topic_count = db.scalar(select(func.count()).select_from(stmt.subquery())) or 0
    groups_count = db.scalar(select(func.count()).select_from(ZsxqGroup)) or 0
    columns_count = db.scalar(select(func.count()).select_from(ZsxqColumn)) or 0
    return ok({"topics": int(topic_count), "groups": int(groups_count), "columns": int(columns_count)})


@router.post("/group/delete")
async def group_delete(request: Request, db: DbSession, _perm=Depends(require_perm("zsxq:manage"))):
    payload = await request.json() if request.headers.get("content-type") else {}
    payload = payload if isinstance(payload, dict) else {}
    group_id = str(payload.get("id") or "").strip()
    if not group_id:
        return ok()
    row = db.get(ZsxqGroup, group_id)
    if row is None:
        return ok()
    service.clear_scraped_data(db, request.app.state.settings, group_id)
    db.delete(row)
    db.flush()
    try:
        zsxq_netdisk.remove_groups(request.app.state.settings, [group_id])
    except Exception:
        pass
    return ok()


@router.post("/group/update")
async def group_update(request: Request, db: DbSession, _perm=Depends(require_perm("zsxq:manage"))):
    payload = await request.json()
    payload = payload if isinstance(payload, dict) else {}
    group_id = payload.get("id")
    if not group_id or payload.get("enabled") is None:
        return ok()
    row = db.get(ZsxqGroup, str(group_id))
    if row is not None:
        row.enabled = bool(payload.get("enabled"))
        db.flush()
        try:
            zsxq_netdisk.export_topics(
                request.app.state.settings,
                db,
                group_ids=[row.id],
                message="已更新星球启用状态",
            )
        except Exception:
            pass
    return ok()


@router.post("/clear")
async def clear(request: Request, db: DbSession, _perm=Depends(require_perm("zsxq:manage"))):
    try:
        payload = await request.json()
    except Exception:
        payload = {}
    payload = payload if isinstance(payload, dict) else {}
    group_id = str(payload.get("id") or "").strip() or None
    if group_id and db.get(ZsxqGroup, group_id) is None:
        return ok()
    result = service.clear_scraped_data(db, request.app.state.settings, group_id)
    return ok(result)


@router.post("/storage/migrate")
async def migrate_storage(request: Request, db: DbSession, _perm=Depends(require_perm("zsxq:manage"))):
    """把知识星球历史图片/附件复制到百度网盘并更新引用；默认保留旧文件。"""
    settings = request.app.state.settings
    if object_storage.backend_type(settings) != "BAIDU":
        raise BusinessException("请先将「系统参数 → 存储设置 → 默认存储后端」切换为 BAIDU")
    if zsxq_migration.is_migrating():
        raise BusinessException("已有知识星球存储迁移任务在执行")
    payload = await request.json() if request.headers.get("content-type") else {}
    payload = payload if isinstance(payload, dict) else {}
    try:
        limit = max(0, int(payload.get("limit") or 0))
    except (TypeError, ValueError) as exc:
        raise BusinessException("limit 参数无效") from exc
    delete_source = bool(payload.get("deleteSource"))
    log_id = uuid7()
    start_task(db, log_id, "zsxq-storage-migrate", "知识星球图片/附件迁移到百度网盘", "zsxq:manage")
    db.commit()
    session_factory = request.app.state.session_factory

    def worker():
        with session_factory() as worker_db:
            logger = TaskLogContext(settings, worker_db, log_id)
            def _progress(payload):
                phase = str((payload or {}).get("phase") or "zsxq")
                storage_migration.set_phase(phase, status=str((payload or {}).get("status") or "running"))
                storage_migration.update_phase(phase, **{k: v for k, v in (payload or {}).items() if k != "phase"})
            try:
                storage_migration.start("MANUAL")
                storage_migration.set_phase("zsxq", status="running", message="正在扫描/迁移知识星球文件")
                zsxq_migration.migrate_legacy_zsxq_storage(
                    settings,
                    worker_db,
                    logger,
                    limit=limit,
                    delete_source=delete_source,
                    progress=_progress,
                )
                finish_task(worker_db, log_id, True)
                worker_db.commit()
                storage_migration.finish("手动知识星球迁移结束")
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
                storage_migration.finish("手动知识星球迁移失败", error=str(exc))

    threading.Thread(target=worker, name=f"zsxq-migrate-{log_id[:6]}", daemon=True).start()
    return ok({"logId": log_id}, msg="已开始知识星球存储迁移，可在后台任务中查看进度")


def _submit_task(app, db, task_type: str, title: str, func) -> str:
    session_factory = app.state.session_factory
    settings = app.state.settings
    log_id = uuid7()
    start_task(db, log_id, task_type, title, "zsxq:manage")
    db.commit()

    def worker():
        with session_factory() as db:
            logger = TaskLogContext(settings, db, log_id)
            try:
                func(settings, session_factory, logger)
                finish_task(db, log_id, True)
                db.commit()
                try:
                    FileLogger(settings, f"task/{log_id}")
                except Exception:
                    pass
            except Exception as exc:
                try:
                    db.rollback()
                except Exception:
                    pass
                finish_task(db, log_id, False, str(exc))
                db.commit()
            finally:
                try:
                    app.state.task_registry.finish(log_id)
                except Exception:
                    pass

    cancel_event = threading.Event()
    try:
        app.state.task_registry.register(log_id, cancel_event)
    except Exception:
        pass
    threading.Thread(target=worker, name=f"zsxq-task-{log_id[:6]}", daemon=True).start()
    return log_id


@router.post("/sync")
async def sync(request: Request, db: DbSession, _perm=Depends(require_perm("zsxq:manage"))):
    try:
        body = await request.json()
    except Exception:
        body = {}
    body = body if isinstance(body, dict) else {}
    backfill = str(body.get("mode") or "").lower() == "backfill"
    task_type = "zsxq-backfill" if backfill else "zsxq-sync"
    title = "知识星球手动历史回填" if backfill else "知识星球手动同步"
    log_id = _submit_task(
        request.app,
        db,
        task_type,
        title,
        service.backfill_all if backfill else service.sync_all,
    )
    return ok({"logId": log_id, "taskLogKey": f"task/{log_id}"})


@router.post("/sync-topic")
async def sync_topic(request: Request, db: DbSession, _perm=Depends(require_perm("zsxq:manage"))):
    try:
        body = await request.json()
    except Exception:
        body = {}
    body = body if isinstance(body, dict) else {}
    raw = body.get("topicId") if body.get("topicId") is not None else body.get("id")
    db.commit()
    logger = FileLogger(request.app.state.settings, f"task/sync-topic-{uuid7()[:8]}")
    result = service.sync_one_topic(
        request.app.state.settings,
        request.app.state.session_factory,
        "" if raw is None else str(raw),
        logger,
    )
    return ok(result)


@router.get("/image")
def image(
    request: Request,
    key: str | None = None,
    u: str | None = None,
    _perm=Depends(require_perm("zsxq:read")),
):
    settings = request.app.state.settings
    object_key = (key or "").strip() or None
    source_url = (u or "").strip() or None
    if object_key is None and source_url:
        if not source_url.startswith("https://images.zsxq.com/"):
            return Response(status_code=400)
        object_key = service.store_image(settings, source_url)
    if not object_key or not service.is_managed_image_key(object_key) or ".." in object_key:
        return Response(status_code=404)
    try:
        data = object_storage.read_object(settings, object_key)
    except Exception:
        return Response(status_code=404)
    return Response(
        content=data,
        media_type=service.image_content_type(data, object_key),
        headers={"Cache-Control": "private, max-age=31536000, immutable"},
    )


@router.get("/groups")
def groups(db: DbSession, _perm=Depends(require_perm("zsxq:read"))):
    rows = db.execute(select(ZsxqGroup).order_by(ZsxqGroup.name)).scalars().all()
    return ok([_serialize_group(row) for row in rows])


@router.get("/columns")
def columns(
    db: DbSession,
    groupId: str | None = None,
    _perm=Depends(require_perm("zsxq:read")),
):
    gid = (groupId or "").strip() or None
    stmt = select(ZsxqColumn)
    if gid:
        stmt = stmt.where(ZsxqColumn.group_id == gid)
    stmt = stmt.order_by(ZsxqColumn.group_id.asc(), ZsxqColumn.name.asc())
    rows = db.execute(stmt).scalars().all()
    return ok([_serialize_column(row) for row in rows])
