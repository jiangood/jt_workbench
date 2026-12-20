from __future__ import annotations

import json
import threading
import urllib.parse
from typing import Any

from sqlalchemy import or_, select

from open_admin import BusinessException
from open_admin.core.utils import now
from open_admin.models import SysFile
from jt_workbench.models import ZsxqComment, ZsxqFile, ZsxqTopic
from jt_workbench.services import backup as backup_service
from jt_workbench.services import note_files
from jt_workbench.services import object_storage
from jt_workbench.services import zsxq as zsxq_service
from jt_workbench.services import zsxq_migration

_BACKUP_CACHE_LOCK = threading.Lock()
_BACKUP_CACHE: dict[str, list[tuple[str, str, str]]] = {}
_PRESIGN_EXPIRES = 7200


def _backup_cache_key(settings) -> str:
    return "|".join(
        [
            str(getattr(settings, "data_dir", "")),
            str(getattr(settings, "file_store_type", "")),
            object_storage.backend_type(settings),
        ]
    )


def _backup_tasks(settings) -> list[tuple[str, str, str]]:
    cache_key = _backup_cache_key(settings)
    with _BACKUP_CACHE_LOCK:
        cached = _BACKUP_CACHE.get(cache_key)
        if cached is not None:
            return list(cached)
    pending: list[tuple[str, str, str]] = []
    try:
        for old_key in sorted(backup_service._list_legacy_keys(settings)):
            filename = old_key.rsplit("/", 1)[-1]
            target = backup_service.BACKUP_KEY_PREFIX + filename
            if object_storage.remote_meta(settings, target) is not None:
                continue
            pending.append((old_key, target, filename))
    except Exception:
        pending = []
    with _BACKUP_CACHE_LOCK:
        _BACKUP_CACHE[cache_key] = pending
    return list(pending)


def _mark_backup_done(settings, target: str) -> None:
    cache_key = _backup_cache_key(settings)
    with _BACKUP_CACHE_LOCK:
        items = _BACKUP_CACHE.get(cache_key)
        if items is not None:
            _BACKUP_CACHE[cache_key] = [item for item in items if item[1] != target]


def _legacy_download_url(settings, old_key: str) -> str:
    storage = (getattr(settings, "file_store_type", "LOCAL") or "LOCAL").strip().upper()
    if storage == "S3":
        try:
            from open_admin.core.files import _s3_bucket, _s3_client
        except Exception as exc:
            raise BusinessException("旧对象存储 S3 客户端不可用") from exc
        client = _s3_client(settings)
        bucket = _s3_bucket(settings)
        return client.generate_presigned_url(
            "get_object",
            Params={"Bucket": bucket, "Key": old_key},
            ExpiresIn=_PRESIGN_EXPIRES,
        )
    return "/api/storage/migration/download?key=" + urllib.parse.quote(old_key, safe="")


def _target_remote_path(backend, target_key: str) -> str:
    key = str(target_key or "").strip()
    if key.startswith(object_storage.KEY_PREFIX):
        key = key[len(object_storage.KEY_PREFIX):]
    key = key.lstrip("/")
    return f"{backend.cfg.root_path}/{key}"


def _collect_candidates(settings, db) -> list[tuple[str, str, str, str, int | None]]:
    """收集全部待迁移历史对象（顺序：备份、笔记附件、星球附件、星球图片）。"""
    candidates: list[tuple[str, str, str, str, int | None]] = []
    seen_targets: set[str] = set()

    def add(kind: str, old_key: str, target_key: str, filename: str, size: int | None) -> None:
        if not old_key or not target_key or target_key in seen_targets:
            return
        seen_targets.add(target_key)
        candidates.append((kind, old_key, target_key, filename, size))

    for old_key, target, filename in _backup_tasks(settings):
        add("backup", old_key, target, filename, None)

    rows = db.execute(select(SysFile).where(SysFile.join_table == "note")).scalars().all()
    for row in rows:
        old_key = note_files.storage_key(row)
        if not old_key or object_storage.is_baidu_key(old_key):
            continue
        target = note_files.target_key(
            settings,
            row.object_name,
            row.origin_name,
            is_image=(str(row.type or "").lower() == "image" or str(row.suffix or "").lower() in {"jpg", "jpeg", "png", "gif", "webp", "bmp", "svg"}),
        )
        add("note-file", old_key, target, row.origin_name or note_files.source_path_hint(old_key), int(row.size) if row.size else None)

    file_rows = db.execute(
        select(ZsxqFile).where(ZsxqFile.s3_key.is_not(None), ZsxqFile.s3_key != "")
    ).scalars().all()
    for row in file_rows:
        old_key = str(row.s3_key or "")
        if not old_key or object_storage.is_baidu_key(old_key):
            continue
        target = zsxq_migration._file_target_key(old_key, row.file_id)
        add("zsxq-file", old_key, target, row.name or row.file_id or old_key.rsplit("/", 1)[-1], int(row.file_size) if row.file_size else None)

    pattern = f"%{zsxq_service.LEGACY_IMAGE_PREFIX}%"
    topics = db.execute(
        select(ZsxqTopic).where(or_(ZsxqTopic.images.like(pattern), ZsxqTopic.cover.like(pattern)))
    ).scalars().all()
    comment_rows = db.execute(
        select(ZsxqComment).where(ZsxqComment.images.like(pattern))
    ).scalars().all()
    image_keys: list[str] = []
    seen_old: set[str] = set()
    for topic in topics:
        for key in zsxq_service.parse_keys(topic.images):
            if key and key.startswith(zsxq_service.LEGACY_IMAGE_PREFIX) and key not in seen_old:
                seen_old.add(key)
                image_keys.append(key)
        cover = str(topic.cover or "")
        if cover.startswith(zsxq_service.LEGACY_IMAGE_PREFIX) and cover not in seen_old:
            seen_old.add(cover)
            image_keys.append(cover)
    for comment in comment_rows:
        for key in zsxq_service.parse_keys(comment.images):
            if key and key.startswith(zsxq_service.LEGACY_IMAGE_PREFIX) and key not in seen_old:
                seen_old.add(key)
                image_keys.append(key)
    for old_key in image_keys:
        target = zsxq_migration._image_target_key(old_key)
        add("zsxq-image", old_key, target, old_key.rsplit("/", 1)[-1], None)
    return candidates


def next_tasks(
    settings,
    db,
    *,
    limit: int = 100,
    exclude_targets: list[str] | None = None,
) -> dict[str, Any]:
    if object_storage.backend_type(settings) != "BAIDU":
        return {"tasks": [], "done": True, "message": "当前存储后端不是百度网盘", "totalTasks": 0, "totalBytes": 0}
    limit = max(1, min(int(limit or 100), 200))
    excluded = {str(item) for item in (exclude_targets or []) if str(item).strip()}
    all_candidates = _collect_candidates(settings, db)
    total_tasks = len(all_candidates)
    total_bytes = sum(int(size) for *_rest, size in all_candidates if size and int(size) > 0)
    candidates = [item for item in all_candidates if item[2] not in excluded]

    if not candidates:
        return {"tasks": [], "done": True, "totalTasks": total_tasks, "totalBytes": total_bytes}

    backend = object_storage.baidu_client(settings)
    token_info = backend.token_info()
    access_token = str(token_info.get("accessToken") or "")
    tasks: list[dict[str, Any]] = []
    for kind, old_key, target, filename, size in candidates[:limit]:
        meta = object_storage.remote_meta(settings, target)
        skip_upload = meta is not None and (size is None or int(meta.get("size") or 0) == size)
        task: dict[str, Any] = {
            "kind": kind,
            "oldKey": old_key,
            "targetKey": target,
            "remotePath": _target_remote_path(backend, target),
            "filename": filename,
            "size": size,
            "skipUpload": skip_upload,
            "accessToken": access_token,
            "chunkSize": 4 * 1024 * 1024,
        }
        if not skip_upload:
            task["downloadUrl"] = _legacy_download_url(settings, old_key)
        tasks.append(task)
    return {
        "tasks": tasks,
        "done": len(tasks) == 0,
        "totalTasks": total_tasks,
        "totalBytes": total_bytes,
    }


def _replace_image_key_in_rows(db, old_key: str, target_key: str) -> int:
    pattern = f"%{old_key}%"
    changed = 0
    topics = db.execute(
        select(ZsxqTopic).where(or_(ZsxqTopic.images.like(pattern), ZsxqTopic.cover.like(pattern)))
    ).scalars().all()
    for topic in topics:
        dirty = False
        keys = zsxq_service.parse_keys(topic.images)
        mapped = [target_key if key == old_key else key for key in keys]
        if mapped != keys:
            topic.images = json.dumps(mapped, ensure_ascii=False)
            dirty = True
        if topic.cover == old_key:
            topic.cover = target_key
            dirty = True
        if dirty:
            db.add(topic)
            changed += 1
    comments = db.execute(select(ZsxqComment).where(ZsxqComment.images.like(pattern))).scalars().all()
    for comment in comments:
        keys = zsxq_service.parse_keys(comment.images)
        mapped = [target_key if key == old_key else key for key in keys]
        if mapped != keys:
            comment.images = json.dumps(mapped, ensure_ascii=False)
            db.add(comment)
            changed += 1
    return changed


def complete_task(settings, db, payload: dict[str, Any]) -> dict[str, Any]:
    kind = str(payload.get("kind") or "").strip()
    old_key = str(payload.get("oldKey") or "").strip()
    target_key = str(payload.get("targetKey") or "").strip()
    if kind not in {"backup", "note-file", "zsxq-file", "zsxq-image"}:
        raise BusinessException("迁移任务类型无效")
    if not old_key or not target_key or not object_storage.is_baidu_key(target_key):
        raise BusinessException("迁移任务参数无效")
    meta = object_storage.remote_meta(settings, target_key)
    if meta is None:
        raise BusinessException("百度网盘尚未找到已上传文件")
    remote_size = int(meta.get("size") or 0)
    expected_size = payload.get("size")
    if expected_size is not None:
        try:
            if int(expected_size) > 0 and remote_size != int(expected_size):
                raise BusinessException("百度网盘文件大小校验不一致")
        except (TypeError, ValueError):
            pass

    if kind == "backup":
        _mark_backup_done(settings, target_key)
    elif kind == "note-file":
        rows = db.execute(
            select(SysFile).where(
                or_(
                    SysFile.extra3 == old_key,
                    SysFile.object_name == old_key,
                )
            )
        ).scalars().all()
        for row in rows:
            if note_files.storage_key(row) != old_key:
                continue
            setattr(row, note_files.STORAGE_KEY_FIELD, target_key)
            if not row.size and remote_size:
                row.size = remote_size
            row.update_time = now()
            db.add(row)
    elif kind == "zsxq-file":
        rows = db.execute(
            select(ZsxqFile).where(ZsxqFile.s3_key == old_key)
        ).scalars().all()
        for row in rows:
            row.s3_key = target_key
            if not row.file_size and remote_size:
                row.file_size = remote_size
            row.update_time = now()
            db.add(row)
    elif kind == "zsxq-image":
        _replace_image_key_in_rows(db, old_key, target_key)

    db.commit()
    return {"completed": True, "kind": kind, "targetKey": target_key, "size": remote_size}


def token_info(settings) -> dict[str, Any]:
    return object_storage.baidu_token_info(settings)
