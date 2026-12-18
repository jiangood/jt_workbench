from __future__ import annotations

import logging

from sqlalchemy import MetaData, Table, inspect, select, text

from jt_workbench.models import BookProgress
from jt_workbench.services import book_library

logger = logging.getLogger(__name__)


def migrate_legacy_progress(db, settings=None) -> int:
    """把旧 book 表的阅读进度复制到 book_progress，并清理已下线的旧业务表。

    书籍/音乐元数据已改以百度网盘目录为准；数据库中只保留书籍阅读进度。
    旧 `book` 表仅在升级时读取一次用于承接阅读进度，随后删除；
    `music` / `music_lyric` 不再使用，也一并清理。
    """
    bind = db.get_bind()
    inspector = inspect(bind)
    tables = set(inspector.get_table_names())
    migrated = 0
    if "book" in tables:
        metadata = MetaData()
        legacy = Table("book", metadata, autoload_with=bind)
        rows = db.execute(select(legacy)).mappings().all()
        for row in rows:
            raw_key = str(row.get("r2_key") or "").strip()
            filename = str(row.get("filename") or "").strip()
            if raw_key.startswith(book_library.BOOK_KEY_PREFIX):
                key = raw_key
            elif filename and raw_key:
                key = f"{book_library.BOOK_KEY_PREFIX}{filename}"
            else:
                continue
            if db.get(BookProgress, key) is not None:
                continue
            if not any(
                (
                    row.get("progress"),
                    row.get("read_cfi"),
                    row.get("read_cfi_version"),
                    row.get("read_chapter"),
                    row.get("last_read_at"),
                    row.get("finished_at"),
                    row.get("status") and row.get("status") != "unread",
                )
            ):
                continue
            db.add(
                BookProgress(
                    book_key=key,
                    book_id=str(row.get("id") or "") or None,
                    status=row.get("status") or "unread",
                    progress=row.get("progress") or 0,
                    read_cfi=row.get("read_cfi"),
                    read_cfi_version=row.get("read_cfi_version"),
                    read_chapter=row.get("read_chapter"),
                    last_read_at=row.get("last_read_at"),
                    finished_at=row.get("finished_at"),
                    update_time=row.get("update_time"),
                )
            )
            migrated += 1
        db.flush()
        db.execute(text("DROP TABLE IF EXISTS book"))
    for table_name in ("music_lyric", "music"):
        if table_name in tables:
            db.execute(text(f"DROP TABLE IF EXISTS {table_name}"))
    return migrated
