from __future__ import annotations

import hashlib
from datetime import datetime
from types import SimpleNamespace

from open_admin import BusinessException
from jt_workbench.services import object_storage

BOOK_FOLDER = "书籍"
BOOK_KEY_PREFIX = f"{object_storage.KEY_PREFIX}{BOOK_FOLDER}/"
BOOK_EXTS = {"epub", "pdf"}


def require_supported(settings) -> None:
    if object_storage.backend_type(settings) != "BAIDU":
        raise BusinessException("书籍库直接读取百度网盘目录，请先将「系统参数 → 存储设置 → 默认存储后端」设为 BAIDU")


def folder(settings) -> str:
    backend = object_storage.baidu_client(settings)
    return f"{backend.cfg.root_path}/{BOOK_FOLDER}"


def _format_time(timestamp: int | None) -> str | None:
    if not timestamp:
        return None
    try:
        return datetime.fromtimestamp(timestamp).strftime("%Y-%m-%d %H:%M:%S")
    except (OverflowError, OSError, ValueError):
        return None


def _version_for(key: str, size: int, update_time: str | None) -> str:
    digest = hashlib.sha1(f"{key}:{size}:{update_time or ''}".encode("utf-8")).hexdigest()[:16]
    return f"baidu-{digest}"


def _id_for(key: str) -> str:
    return "b" + hashlib.sha1(key.encode("utf-8")).hexdigest()[:20]


def list_items(settings) -> list[dict]:
    require_supported(settings)
    backend = object_storage.baidu_client(settings)
    base = folder(settings)
    raw_items = backend.list_dir(base) or []
    items: list[dict] = []
    for entry in raw_items:
        if not isinstance(entry, dict) or int(entry.get("isdir") or 0) != 0:
            continue
        path = str(entry.get("path") or "")
        if not path.startswith(base + "/"):
            continue
        name = path[len(base) + 1:]
        if not name or "/" in name or name.startswith("."):
            continue
        ext = name.rsplit(".", 1)[1].lower() if "." in name else ""
        if ext not in BOOK_EXTS:
            continue
        key = f"{BOOK_KEY_PREFIX}{name}"
        size = int(entry.get("size") or 0)
        mtime = int(entry.get("server_mtime") or entry.get("server_ctime") or 0)
        update_time = _format_time(mtime)
        title = name[: -(len(ext) + 1)] if ext else name
        items.append(
            {
                "id": _id_for(key),
                "title": title or name,
                "author": None,
                "summary": None,
                "publisher": None,
                "pubYear": None,
                "coverUrl": None,
                "format": ext,
                "fmt": ext,
                "status": "unread",
                "progress": 0,
                "readMinutes": None,
                "category": None,
                "rating": None,
                "r2Key": key,
                "version": _version_for(key, size, update_time),
                "filename": name,
                "size": size,
                "sourceCreatedAt": None,
                "doubanId": None,
                "doubanUrl": None,
                "finishedAt": None,
                "lastReadAt": None,
                "readCfi": None,
                "readCfiVersion": None,
                "readChapter": None,
                "updateTime": update_time,
                "_mtime": mtime,
            }
        )
    items.sort(key=lambda item: (item["_mtime"], item["filename"]), reverse=True)
    return items


def resolve_item(settings, book_id: str | None) -> dict | None:
    target = str(book_id or "").strip()
    if not target:
        return None
    for item in list_items(settings):
        if item["id"] == target:
            return item
    return None


def item_for_key(settings, key: str) -> dict | None:
    for item in list_items(settings):
        if item["r2Key"] == key:
            return item
    return None


def to_object(item: dict):
    return SimpleNamespace(
        id=item["id"],
        title=item.get("title"),
        format=item.get("format"),
        fmt=item.get("fmt"),
        filename=item.get("filename"),
        size=item.get("size"),
        r2_key=item.get("r2Key"),
        update_time=item.get("updateTime"),
        version=item.get("version"),
    )


def serialize(item: dict, progress=None) -> dict:
    status = (progress.status if progress is not None and progress.status else "unread")
    pct = progress.progress if progress is not None and progress.progress is not None else 0
    return {
        "id": item["id"],
        "title": item["title"],
        "author": item.get("author"),
        "summary": item.get("summary"),
        "publisher": item.get("publisher"),
        "pubYear": item.get("pubYear"),
        "coverUrl": item.get("coverUrl"),
        "format": item.get("format"),
        "fmt": item.get("fmt"),
        "status": status,
        "progress": pct,
        "readMinutes": None,
        "category": None,
        "rating": None,
        "r2Key": item.get("r2Key"),
        "version": item.get("version"),
        "filename": item.get("filename"),
        "size": item.get("size"),
        "sourceCreatedAt": None,
        "doubanId": None,
        "doubanUrl": None,
        "finishedAt": progress.finished_at if progress is not None else None,
        "lastReadAt": progress.last_read_at if progress is not None else None,
        "readCfi": progress.read_cfi if progress is not None else None,
        "readCfiVersion": progress.read_cfi_version if progress is not None else None,
        "readChapter": progress.read_chapter if progress is not None else None,
        "updateTime": item.get("updateTime"),
    }
