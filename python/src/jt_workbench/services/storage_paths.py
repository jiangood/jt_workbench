from __future__ import annotations

import re
import threading
import urllib.parse

from sqlalchemy import select

from open_admin import BusinessException
from jt_workbench.models import Book, Music
from jt_workbench.services import object_storage

_LOCK = threading.Lock()
_RUNNING = False
_OLD_BAIDU_KEY_RE = re.compile(r"^([A-Za-z0-9_-]+)/baidu/[^/]+/(.+)$")
_SPECS = (("book", Book), ("music", Music))


def is_running() -> bool:
    with _LOCK:
        return _RUNNING


def _old_key_of(row) -> str | None:
    key = str(getattr(row, "r2_key", "") or "")
    if not key or key.startswith(object_storage.KEY_PREFIX):
        return None
    match = _OLD_BAIDU_KEY_RE.match(key)
    if match:
        return key
    return None


def reorganize_baidu_paths(settings, db, logger) -> str:
    """把旧 *.?/baidu/<uuid>/<urlencoded> 对象移动到人类可读的 baidu:中文目录/文件名。"""
    global _RUNNING
    with _LOCK:
        if _RUNNING:
            raise BusinessException("已有存储路径整理任务在执行")
        _RUNNING = True
    try:
        if object_storage.backend_type(settings) != "BAIDU":
            raise BusinessException("请先将「系统参数 → 存储设置 → 默认存储后端」切换为 BAIDU")
        moved = 0
        resumed = 0
        failed = 0
        for namespace, model in _SPECS:
            rows = db.execute(select(model).order_by(model.create_time.asc(), model.id.asc())).scalars().all()
            pending = []
            for row in rows:
                old_key = _old_key_of(row)
                if old_key and old_key.startswith(f"{namespace}/baidu/"):
                    pending.append((row, old_key))
            if not pending:
                continue
            for index, (row, old_key) in enumerate(pending, 1):
                try:
                    old_meta = object_storage.remote_meta(settings, old_key)
                    display = str(getattr(row, "filename", "") or "").strip()
                    if not display:
                        display = urllib.parse.unquote(old_key.rsplit("/", 1)[-1])
                    new_key = object_storage.reserve_object_key(settings, namespace, display)
                    new_meta = object_storage.remote_meta(settings, new_key)
                    if old_meta is None:
                        if new_meta is None or (
                            row.size and int(new_meta.get("size") or 0) != int(row.size)
                        ):
                            raise BusinessException("旧对象和新对象都不存在或大小不一致")
                        resumed += 1
                    else:
                        object_storage.move_object(settings, old_key, new_key)
                        moved_meta = object_storage.remote_meta(settings, new_key)
                        expected = int(old_meta.get("size") or 0)
                        if moved_meta is None or int(moved_meta.get("size") or 0) != expected:
                            raise BusinessException("移动后校验失败：远端文件不存在或大小不一致")
                        if not row.size:
                            row.size = expected
                        moved += 1
                    row.r2_key = new_key
                    db.flush()
                    db.commit()
                    object_storage.forget_cached_key(settings, old_key)
                    try:
                        logger.info(
                            f"[{namespace} {index}/{len(pending)}] {old_key} -> {new_key}"
                        )
                    except Exception:
                        pass
                except Exception as exc:
                    failed += 1
                    try:
                        db.rollback()
                    except Exception:
                        pass
                    try:
                        logger.warn(
                            f"[{namespace} {index}/{len(pending)}] 整理失败 {old_key}：{exc}"
                        )
                    except Exception:
                        pass

        cleaned: list[str] = []
        root = object_storage.baidu_root_path(settings)
        for namespace, model in _SPECS:
            remaining = db.execute(select(model).where(model.r2_key.like(f"{namespace}/baidu/%"))).scalars().all()
            if remaining:
                continue
            for remote_dir in (f"{root}/{namespace}/baidu", f"{root}/{namespace}"):
                if object_storage.remove_empty_remote_dir(settings, remote_dir):
                    cleaned.append(remote_dir)
                    try:
                        logger.info(f"已清理空目录 {remote_dir}")
                    except Exception:
                        pass
                else:
                    break
        summary = f"存储路径整理完成：移动 {moved}，续跑跳过 {resumed}，失败 {failed}，清理空目录 {len(cleaned)}"
        try:
            logger.info(summary)
        except Exception:
            pass
        return summary
    finally:
        with _LOCK:
            _RUNNING = False
