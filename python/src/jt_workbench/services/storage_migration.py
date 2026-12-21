from __future__ import annotations

import json
import threading
from datetime import datetime, timezone
from typing import Any

from sqlalchemy import and_, or_, select

_LOCK = threading.Lock()
_STATE: dict[str, Any] = {
    "running": False,
    "phase": "idle",
    "message": None,
    "startedAt": None,
    "finishedAt": None,
    "updatedAt": None,
    "lastError": None,
    "phases": {},
}


def _now() -> str:
    return datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")


def _default_phase() -> dict[str, Any]:
    return {
        "status": "pending",
        "total": None,
        "processed": 0,
        "migrated": 0,
        "skipped": 0,
        "failed": 0,
        "message": None,
        "startedAt": None,
        "finishedAt": None,
    }


def reset() -> None:
    with _LOCK:
        _STATE.update(
            {
                "running": False,
                "phase": "idle",
                "message": None,
                "startedAt": None,
                "finishedAt": None,
                "updatedAt": _now(),
                "lastError": None,
                "phases": {},
            }
        )


def start(mode: str) -> None:
    with _LOCK:
        _STATE.update(
            {
                "running": True,
                "mode": mode,
                "phase": "starting",
                "message": "准备开始自动迁移",
                "startedAt": _now(),
                "finishedAt": None,
                "updatedAt": _now(),
                "lastError": None,
                "phases": {
                    "note": _default_phase(),
                    "backup": _default_phase(),
                    "zsxq": _default_phase(),
                },
            }
        )


def finish(message: str | None = None, *, error: str | None = None) -> None:
    with _LOCK:
        _STATE["running"] = False
        _STATE["phase"] = "done" if not error else "error"
        _STATE["message"] = message
        _STATE["lastError"] = error
        _STATE["finishedAt"] = _now()
        _STATE["updatedAt"] = _now()


def set_phase(phase: str, *, status: str = "running", message: str | None = None, total: int | None = None) -> None:
    with _LOCK:
        _STATE["phase"] = phase
        _STATE["message"] = message
        _STATE["updatedAt"] = _now()
        phases = _STATE.setdefault("phases", {})
        item = phases.setdefault(phase, _default_phase())
        item["status"] = status
        if total is not None:
            item["total"] = total
        if message is not None:
            item["message"] = message
        if status == "running" and not item.get("startedAt"):
            item["startedAt"] = _now()
        if status in {"done", "skipped", "error"}:
            item["finishedAt"] = _now()


def update_phase(
    phase: str,
    *,
    total: int | None = None,
    processed: int | None = None,
    migrated: int | None = None,
    skipped: int | None = None,
    failed: int | None = None,
    message: str | None = None,
    status: str | None = None,
) -> None:
    with _LOCK:
        _STATE["updatedAt"] = _now()
        if message is not None:
            _STATE["message"] = message
        phases = _STATE.setdefault("phases", {})
        item = phases.setdefault(phase, _default_phase())
        for key, value in (
            ("total", total),
            ("processed", processed),
            ("migrated", migrated),
            ("skipped", skipped),
            ("failed", failed),
            ("message", message),
            ("status", status),
        ):
            if value is not None:
                item[key] = value
        if status == "running" and not item.get("startedAt"):
            item["startedAt"] = _now()
        if status in {"done", "skipped", "error"}:
            item["finishedAt"] = _now()


def cleanup_legacy_s3(settings, db, *, mode: str = "dry-run", prefixes: list[str] | None = None, include_note_sysfile_refs: bool = True) -> dict[str, Any]:
    """清理已迁移成功的S3冗余对象（默认dry-run）。仅处理明确前缀，且仅删除DB已无引用/百度已存在目标的对象。"""
    mode = str(mode or "dry-run").strip().lower()
    if mode not in {"dry-run", "delete"}:
        raise ValueError("mode must be dry-run or delete")
    allowed = ["zsxq-img/", "zsxq-file/", "private/db-backup/"]
    prefixes = [str(p).strip() for p in (prefixes or allowed) if str(p).strip()]
    prefixes = [p for p in prefixes if p in allowed]
    if not prefixes:
        prefixes = allowed

    from open_admin.models import SysFile
    from open_admin.core.files import _s3_client, _s3_bucket
    from jt_workbench.models import ZsxqTopic, ZsxqComment, ZsxqFile
    from jt_workbench.services import object_storage

    client = _s3_client(settings)
    bucket = _s3_bucket(settings)

    def s3_keys(prefix: str):
        token = None
        while True:
            kwargs = {"Bucket": bucket, "Prefix": prefix}
            if token:
                kwargs["ContinuationToken"] = token
            resp = client.list_objects_v2(**kwargs)
            for item in resp.get("Contents", []):
                key = str(item.get("Key") or "")
                if key and not key.endswith("/"):
                    yield key
            if not resp.get("IsTruncated"):
                break
            token = resp.get("NextContinuationToken")

    zsxq_file_refs = set(k for (k,) in db.execute(select(ZsxqFile.s3_key).where(ZsxqFile.s3_key.is_not(None))).all() if k)
    zsxq_img_refs = set()
    for images, cover in db.execute(select(ZsxqTopic.images, ZsxqTopic.cover)).all():
        if cover:
            zsxq_img_refs.add(str(cover))
        if images:
            try:
                for x in json.loads(images):
                    if x:
                        zsxq_img_refs.add(str(x))
            except Exception:
                pass
    for (images,) in db.execute(select(ZsxqComment.images)).all():
        if images:
            try:
                for x in json.loads(images):
                    if x:
                        zsxq_img_refs.add(str(x))
            except Exception:
                pass

    note_legacy_candidates = set()
    if include_note_sysfile_refs:
        rows = db.execute(select(SysFile).where(SysFile.join_table == 'note')).scalars().all()
        for row in rows:
            extra3 = str(getattr(row, 'extra3', None) or '').strip()
            object_name = str(getattr(row, 'object_name', None) or '').strip()
            if extra3.startswith('baidu:') and object_name and not object_name.startswith('baidu:'):
                note_legacy_candidates.add(object_name)

    candidates: list[dict[str, str]] = []
    for prefix in prefixes:
        for key in s3_keys(prefix):
            reason = None
            if prefix == 'zsxq-img/':
                if key not in zsxq_img_refs:
                    reason = 'zsxq-img DB无引用(已迁移或冗余)'
            elif prefix == 'zsxq-file/':
                if key not in zsxq_file_refs:
                    reason = 'zsxq-file DB无引用(已迁移或冗余)'
            elif prefix == 'private/db-backup/':
                filename = key.rsplit('/', 1)[-1]
                target = 'baidu:数据库备份/' + filename
                meta = object_storage.remote_meta(settings, target)
                if meta is not None:
                    reason = 'S3备份在百度网盘已有同名文件'
            if reason:
                candidates.append({"key": key, "reason": reason})

    if include_note_sysfile_refs:
        for key in sorted(note_legacy_candidates):
            active = db.execute(select(SysFile.id).where(or_(
                SysFile.extra3 == key,
                and_(SysFile.extra3.is_(None), SysFile.object_name == key),
                and_(SysFile.extra3 == '', SysFile.object_name == key),
            ))).first()
            if active:
                continue
            try:
                client.head_object(Bucket=bucket, Key=key)
            except Exception:
                continue
            candidates.append({"key": key, "reason": "笔记文件已迁移到百度(extra3=baidu)，旧S3对象无活动引用"})

    # dedupe
    seen = set()
    uniq = []
    for item in candidates:
        k = item["key"]
        if k in seen:
            continue
        seen.add(k)
        uniq.append(item)
    candidates = uniq

    deleted = 0
    if mode == 'delete':
        for item in candidates:
            client.delete_object(Bucket=bucket, Key=item["key"])
            deleted += 1

    return {
        "mode": mode,
        "bucket": bucket,
        "prefixes": prefixes,
        "includeNoteSysfileRefs": include_note_sysfile_refs,
        "candidateCount": len(candidates),
        "deletedCount": deleted,
        "candidates": candidates[:500],
        "truncated": len(candidates) > 500,
    }


def snapshot() -> dict[str, Any]:
    with _LOCK:
        import copy

        return copy.deepcopy(_STATE)
