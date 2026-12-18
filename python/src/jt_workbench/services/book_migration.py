from __future__ import annotations

import threading
import urllib.parse

from sqlalchemy import select

from open_admin import BusinessException
from jt_workbench.models import Book
from jt_workbench.services import object_storage

_LOCK = threading.Lock()
_RUNNING = False


def is_migrating() -> bool:
    with _LOCK:
        return _RUNNING


def _display_name(old_key: str, filename: str | None) -> str:
    name = str(filename or "").strip()
    if name:
        return name
    tail = old_key.rsplit("/", 1)[-1]
    decoded = urllib.parse.unquote(tail).strip()
    return decoded or "book.epub"


def migrate_legacy_books(
    settings,
    db,
    logger,
    *,
    limit: int = 0,
    delete_source: bool = False,
) -> str:
    """把旧存储中的书籍复制到百度网盘并更新 Book.r2_key；可重复执行/断点续跑。"""
    global _RUNNING
    with _LOCK:
        if _RUNNING:
            raise BusinessException("已有书库迁移任务在执行")
        _RUNNING = True
    try:
        if object_storage.backend_type(settings) != "BAIDU":
            raise BusinessException("请先将「系统参数 → 存储设置 → 默认存储后端」切换为 BAIDU")
        rows = db.execute(select(Book).order_by(Book.create_time.asc(), Book.id.asc())).scalars().all()
        pending = [row for row in rows if row.r2_key and not object_storage.is_baidu_key(row.r2_key)]
        if limit and limit > 0:
            pending = pending[:limit]
        if not pending:
            message = "没有需要迁移的旧书籍"
            try:
                logger.info(message)
            except Exception:
                pass
            return message

        migrated = 0
        already = 0
        failed = 0
        for index, book in enumerate(pending, 1):
            old_key = str(book.r2_key or "")
            try:
                filename = _display_name(old_key, book.filename)
                expected_size = int(book.size) if book.size else None
                base_key = object_storage.new_object_key(settings, "book", filename)
                owner = db.execute(
                    select(Book).where(Book.r2_key == base_key, Book.id != book.id)
                ).scalars().first()
                meta = object_storage.remote_meta(settings, base_key)
                if owner is not None:
                    target_key = object_storage.reserve_object_key(
                        settings, "book", filename, avoid_key=base_key
                    )
                elif meta is not None and not (
                    expected_size and int(meta.get("size") or 0) == expected_size
                ):
                    target_key = object_storage.reserve_object_key(settings, "book", filename)
                else:
                    target_key = base_key

                meta = object_storage.remote_meta(settings, target_key)
                uploaded = False
                if meta is not None and expected_size and int(meta.get("size") or 0) == expected_size:
                    # 上一次已完成上传但未提交记录：直接切 key
                    already += 1
                else:
                    data = object_storage.read_object(settings, old_key)
                    expected_size = len(data)
                    object_storage.save_object(settings, target_key, data)
                    remote = object_storage.remote_meta(settings, target_key)
                    if remote is None or int(remote.get("size") or 0) != expected_size:
                        raise BusinessException("迁移校验失败：远端文件大小不一致")
                    if not book.size:
                        book.size = expected_size
                    uploaded = True

                book.r2_key = target_key
                db.flush()
                db.commit()
                if uploaded:
                    migrated += 1
                if delete_source:
                    try:
                        object_storage.delete_object(settings, old_key)
                    except Exception as exc:
                        try:
                            logger.warn(f"迁移成功但删除旧文件失败（{old_key}）：{exc}")
                        except Exception:
                            pass
                try:
                    logger.info(f"[{index}/{len(pending)}] 已迁移《{book.title or filename}》到 {target_key}")
                except Exception:
                    pass
            except Exception as exc:
                failed += 1
                try:
                    db.rollback()
                except Exception:
                    pass
                try:
                    logger.warn(f"[{index}/{len(pending)}] 迁移失败《{book.title or book.id}》：{exc}")
                except Exception:
                    pass
        summary = f"书库迁移完成：成功 {migrated}，续跑跳过 {already}，失败 {failed}"
        try:
            logger.info(summary)
        except Exception:
            pass
        return summary
    finally:
        with _LOCK:
            _RUNNING = False
