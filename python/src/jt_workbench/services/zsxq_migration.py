from __future__ import annotations

import json
import threading

from sqlalchemy import or_, select

from open_admin import BusinessException
from open_admin.core.utils import now
from jt_workbench.models import ZsxqComment, ZsxqFile, ZsxqTopic
from jt_workbench.services import object_storage
from jt_workbench.services import zsxq as zsxq_service

_LOCK = threading.Lock()
_RUNNING = False


def is_migrating() -> bool:
    with _LOCK:
        return _RUNNING


def _image_target_key(old_key: str) -> str:
    key = str(old_key or "").strip()
    tail = key[len(zsxq_service.LEGACY_IMAGE_PREFIX):] if key.startswith(zsxq_service.LEGACY_IMAGE_PREFIX) else key
    tail = tail.lstrip("/").rsplit("/", 1)[-1] or "image"
    return zsxq_service.IMAGE_PREFIX + object_storage.sanitize_object_filename(tail)


def _file_target_key(old_key: str, file_id: str | None = None) -> str:
    key = str(old_key or "").strip()
    tail = key[len(zsxq_service.LEGACY_FILE_PREFIX):] if key.startswith(zsxq_service.LEGACY_FILE_PREFIX) else key
    tail = tail.lstrip("/").rsplit("/", 1)[-1]
    if not tail:
        tail = str(file_id or "attachment")
    return zsxq_service.FILE_PREFIX + object_storage.sanitize_object_filename(tail)


def _copy_if_needed(settings, old_key: str, target_key: str, expected_size: int | None = None) -> tuple[bool, int]:
    meta = object_storage.remote_meta(settings, target_key)
    if meta is not None:
        remote_size = int(meta.get("size") or 0)
        if expected_size is None or remote_size == expected_size:
            return False, remote_size
    data = object_storage.read_object(settings, old_key)
    object_storage.save_object(settings, target_key, data)
    remote = object_storage.remote_meta(settings, target_key)
    if remote is None or int(remote.get("size") or 0) != len(data):
        raise BusinessException("迁移校验失败：远端文件大小不一致")
    return True, len(data)


def migrate_legacy_zsxq_storage(
    settings,
    db,
    logger,
    *,
    limit: int = 0,
    delete_source: bool = False,
    progress=None,
) -> str:
    """把知识星球图片/附件从旧存储迁移到百度网盘，并更新数据库引用；可重复执行。"""
    global _RUNNING
    with _LOCK:
        if _RUNNING:
            raise BusinessException("已有知识星球存储迁移任务在执行")
        _RUNNING = True
    try:
        if object_storage.backend_type(settings) != "BAIDU":
            raise BusinessException("请先将「系统参数 → 存储设置 → 默认存储后端」切换为 BAIDU")

        # 先读出待迁移清单并结束只读事务，避免网络上传期间长时间占用数据库连接
        file_rows = db.execute(
            select(
                ZsxqFile.id,
                ZsxqFile.s3_key,
                ZsxqFile.file_id,
                ZsxqFile.name,
                ZsxqFile.file_size,
            ).where(ZsxqFile.s3_key.is_not(None), ZsxqFile.s3_key != "")
        ).all()
        pending_files = [
            (row.id, str(row.s3_key), row.file_id, row.name, row.file_size)
            for row in file_rows
            if row.s3_key and not object_storage.is_baidu_key(row.s3_key)
        ]
        pending_images: list[str] = []
        seen_images: set[str] = set()
        for row in db.execute(select(ZsxqTopic.images, ZsxqTopic.cover)).all():
            for key in zsxq_service.parse_keys(row.images):
                if key and key not in seen_images and key.startswith(zsxq_service.LEGACY_IMAGE_PREFIX):
                    seen_images.add(key)
                    pending_images.append(key)
            cover = str(row.cover or "")
            if cover and cover not in seen_images and cover.startswith(zsxq_service.LEGACY_IMAGE_PREFIX):
                seen_images.add(cover)
                pending_images.append(cover)
        for row in db.execute(select(ZsxqComment.images)).all():
            for key in zsxq_service.parse_keys(row.images):
                if key and key not in seen_images and key.startswith(zsxq_service.LEGACY_IMAGE_PREFIX):
                    seen_images.add(key)
                    pending_images.append(key)
        db.commit()

        items: list[tuple[str, object]] = [("file", row) for row in pending_files]
        items.extend(("image", key) for key in pending_images)
        if limit and limit > 0:
            items = items[:limit]
        if not items:
            message = "没有需要迁移的知识星球文件"
            try:
                logger.info(message)
            except Exception:
                pass
            if progress:
                try:
                    progress({"phase": "zsxq", "status": "done", "total": 0, "processed": 0, "migrated": 0, "skipped": 0, "failed": 0, "message": message})
                except Exception:
                    pass
            return message

        migrated_files = already_files = failed_files = 0
        image_map: dict[str, str] = {}
        migrated_images = already_images = failed_images = 0
        total = len(items)
        if progress:
            try:
                progress({"phase": "zsxq", "status": "running", "total": total, "processed": 0, "migrated": 0, "skipped": 0, "failed": 0, "message": f"待迁移知识星球文件 {total} 个"})
            except Exception:
                pass
        for index, (kind, item) in enumerate(items, 1):
            try:
                if kind == "file":
                    row_id, old_key, file_id, name, file_size = item  # type: ignore[misc]
                    target = _file_target_key(old_key, file_id)
                    expected = int(file_size) if file_size else None
                    uploaded, size = _copy_if_needed(settings, old_key, target, expected)
                    row = db.get(ZsxqFile, row_id)
                    if row is None:
                        raise BusinessException("知识星球附件记录不存在")
                    row.s3_key = target
                    if not row.file_size:
                        row.file_size = size
                    row.update_time = now()
                    db.add(row)
                    db.flush()
                    db.commit()
                    if uploaded:
                        migrated_files += 1
                    else:
                        already_files += 1
                    if delete_source:
                        try:
                            object_storage.delete_object(settings, old_key)
                        except Exception as exc:
                            try:
                                logger.warn(f"迁移成功但删除旧附件失败（{old_key}）：{exc}")
                            except Exception:
                                pass
                    label = name or file_id or old_key
                    try:
                        logger.info(f"[{index}/{len(items)}] 已迁移知识星球附件 {label}")
                    except Exception:
                        pass
                else:
                    old_key = str(item)
                    target = _image_target_key(old_key)
                    uploaded, _size = _copy_if_needed(settings, old_key, target)
                    image_map[old_key] = target
                    if uploaded:
                        migrated_images += 1
                    else:
                        already_images += 1
            except Exception as exc:
                if kind == "file":
                    failed_files += 1
                else:
                    failed_images += 1
                try:
                    db.rollback()
                except Exception:
                    pass
                try:
                    logger.warn(f"[{index}/{len(items)}] 迁移失败 {item!r}：{exc}")
                except Exception:
                    pass
            if progress:
                try:
                    progress({"phase": "zsxq", "status": "running", "total": total, "processed": index, "migrated": migrated_files + migrated_images, "skipped": already_files + already_images, "failed": failed_files + failed_images, "message": f"知识星球文件 {index}/{total}"})
                except Exception:
                    pass

        if image_map:
            # 所有图片复制完成后，再分批更新数据库引用
            pattern = f"%{zsxq_service.LEGACY_IMAGE_PREFIX}%"
            topic_rows = db.execute(
                select(ZsxqTopic).where(
                    or_(ZsxqTopic.images.like(pattern), ZsxqTopic.cover.like(pattern))
                )
            ).scalars().all()
            changed_topics = 0
            for index, topic in enumerate(topic_rows, 1):
                changed = False
                keys = zsxq_service.parse_keys(topic.images)
                mapped = [image_map.get(key, key) for key in keys]
                if mapped != keys:
                    topic.images = json.dumps(mapped, ensure_ascii=False)
                    changed = True
                if topic.cover in image_map:
                    topic.cover = image_map[topic.cover]
                    changed = True
                if changed:
                    db.add(topic)
                    changed_topics += 1
                if changed and index % 200 == 0:
                    db.commit()
            db.commit()
            comment_rows = db.execute(
                select(ZsxqComment).where(ZsxqComment.images.like(pattern))
            ).scalars().all()
            changed_comments = 0
            for index, comment in enumerate(comment_rows, 1):
                keys = zsxq_service.parse_keys(comment.images)
                mapped = [image_map.get(key, key) for key in keys]
                if mapped != keys:
                    comment.images = json.dumps(mapped, ensure_ascii=False)
                    db.add(comment)
                    changed_comments += 1
                    if changed_comments % 200 == 0:
                        db.commit()
            db.commit()
            if delete_source:
                for old_key in image_map:
                    try:
                        object_storage.delete_object(settings, old_key)
                    except Exception as exc:
                        try:
                            logger.warn(f"迁移成功但删除旧图片失败（{old_key}）：{exc}")
                        except Exception:
                            pass
            try:
                logger.info(f"已更新知识星球图片引用：话题 {changed_topics} 条，评论 {changed_comments} 条")
            except Exception:
                pass

        summary = (
            f"知识星球存储迁移完成：附件成功 {migrated_files}、续跑跳过 {already_files}、失败 {failed_files}；"
            f"图片成功 {migrated_images}、续跑跳过 {already_images}、失败 {failed_images}"
        )
        try:
            logger.info(summary)
        except Exception:
            pass
        if progress:
            try:
                progress({"phase": "zsxq", "status": "done", "total": total, "processed": total, "migrated": migrated_files + migrated_images, "skipped": already_files + already_images, "failed": failed_files + failed_images, "message": summary})
            except Exception:
                pass
        return summary
    finally:
        with _LOCK:
            _RUNNING = False
