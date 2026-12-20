from __future__ import annotations

import threading

from sqlalchemy import select

from open_admin import BusinessException
from open_admin.models import SysFile
from jt_workbench.models import Note
from jt_workbench.services import note as note_service
from jt_workbench.services import note_files
from jt_workbench.services import object_storage

_LOCK = threading.Lock()
_RUNNING = False


def is_migrating() -> bool:
    with _LOCK:
        return _RUNNING


def _note_file_rows(db) -> list[SysFile]:
    rows = list(db.execute(select(SysFile).where(SysFile.join_table == note_service.JOIN_TABLE)).scalars().all())
    seen = {row.object_name for row in rows if row.object_name}
    refs: set[str] = set()
    for note in db.execute(select(Note)).scalars().all():
        refs.update(note_service._all_refs(note))
    missing = [name for name in refs if name and name not in seen]
    if missing:
        for row in db.execute(select(SysFile).where(SysFile.object_name.in_(missing))).scalars().all():
            rows.append(row)
    return rows


def _is_image(row: SysFile) -> bool:
    if (row.type or "").strip().lower() == "image":
        return True
    object_name = str(row.object_name or "").lower()
    if object_name.startswith("public/img/") or "/img/" in object_name:
        return True
    suffix = str(row.suffix or "").lower()
    if not suffix and "." in object_name:
        suffix = object_name.rsplit(".", 1)[1]
    return suffix in {"jpg", "jpeg", "png", "gif", "webp", "bmp", "svg"}


def migrate_legacy_note_files(
    settings,
    db,
    logger,
    *,
    limit: int = 0,
    delete_source: bool = False,
    progress=None,
) -> str:
    """把笔记引用的旧存储对象复制到百度网盘；可重复执行/断点续跑。"""
    global _RUNNING
    with _LOCK:
        if _RUNNING:
            raise BusinessException("已有笔记文件迁移任务在执行")
        _RUNNING = True
    try:
        if object_storage.backend_type(settings) != "BAIDU":
            raise BusinessException("请先将「系统参数 → 存储设置 → 默认存储后端」切换为 BAIDU")
        rows = sorted(
            _note_file_rows(db),
            key=lambda row: (str(row.create_time or ""), str(row.id or "")),
        )
        pending = [
            row
            for row in rows
            if row.object_name and not object_storage.is_baidu_key(note_files.storage_key(row))
        ]
        if limit and limit > 0:
            pending = pending[:limit]
        if not pending:
            message = "没有需要迁移的笔记文件"
            try:
                logger.info(message)
            except Exception:
                pass
            if progress:
                try:
                    progress({"phase": "note", "status": "done", "total": 0, "processed": 0, "migrated": 0, "skipped": 0, "failed": 0, "message": message})
                except Exception:
                    pass
            return message

        migrated = 0
        already = 0
        failed = 0
        total = len(pending)
        if progress:
            try:
                progress({"phase": "note", "status": "running", "total": total, "processed": 0, "migrated": 0, "skipped": 0, "failed": 0, "message": f"待迁移笔记文件 {total} 个"})
            except Exception:
                pass
        for index, row in enumerate(pending, 1):
            old_key = note_files.storage_key(row)
            label = row.origin_name or row.object_name or row.id
            try:
                target_key = note_files.target_key(
                    settings,
                    row.object_name,
                    row.origin_name or note_files.source_path_hint(old_key),
                    is_image=_is_image(row),
                )
                expected_size = int(row.size) if row.size else None
                meta = object_storage.remote_meta(settings, target_key)
                uploaded = False
                if meta is not None and (expected_size is None or int(meta.get("size") or 0) == expected_size):
                    # 上一次已完成上传但未提交记录：直接切 key
                    already += 1
                else:
                    data = object_storage.read_object(settings, old_key)
                    expected_size = len(data)
                    object_storage.save_object(settings, target_key, data)
                    remote = object_storage.remote_meta(settings, target_key)
                    if remote is None or int(remote.get("size") or 0) != expected_size:
                        raise BusinessException("迁移校验失败：远端文件大小不一致")
                    if not row.size:
                        row.size = expected_size
                    uploaded = True

                setattr(row, note_files.STORAGE_KEY_FIELD, target_key)
                db.flush()
                db.commit()
                if uploaded:
                    migrated += 1
                if delete_source:
                    for key in (old_key, note_files.safe_thumb_key(old_key)):
                        try:
                            object_storage.delete_object(settings, key)
                        except Exception as exc:
                            try:
                                logger.warn(f"迁移成功但删除旧文件失败（{key}）：{exc}")
                            except Exception:
                                pass
                try:
                    logger.info(f"[{index}/{len(pending)}] 已迁移笔记文件 {label}")
                except Exception:
                    pass
            except Exception as exc:
                failed += 1
                try:
                    db.rollback()
                except Exception:
                    pass
                try:
                    logger.warn(f"[{index}/{len(pending)}] 迁移失败 {label}：{exc}")
                except Exception:
                    pass
            if progress:
                try:
                    progress({"phase": "note", "status": "running", "total": total, "processed": index, "migrated": migrated, "skipped": already, "failed": failed, "message": f"笔记文件 {index}/{total}：{label}"})
                except Exception:
                    pass
        summary = f"笔记文件迁移完成：成功 {migrated}，续跑跳过 {already}，失败 {failed}"
        try:
            logger.info(summary)
        except Exception:
            pass
        if progress:
            try:
                progress({"phase": "note", "status": "done", "total": total, "processed": total, "migrated": migrated, "skipped": already, "failed": failed, "message": summary})
            except Exception:
                pass
        return summary
    finally:
        with _LOCK:
            _RUNNING = False
