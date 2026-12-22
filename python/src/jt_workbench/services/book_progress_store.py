from __future__ import annotations

import copy
import json
import threading
import time
from typing import Any

from open_admin.core.utils import now
from jt_workbench.models import BookProgress
from jt_workbench.services import object_storage

SIDECAR_KEY_BAIDU = "baidu:书籍/.jt/book-progress.json"


_CACHE_LOCK = threading.RLock()
_WRITE_LOCK = threading.RLock()
_CACHE: dict[str, tuple[float, dict[str, Any]]] = {}
_CACHE_TTL_SECONDS = 5.0


def _sidecar_key(settings) -> str | None:
    if object_storage.backend_type(settings) == "BAIDU":
        return SIDECAR_KEY_BAIDU
    return None


def _cache_key(settings, key: str) -> str:
    return f"{getattr(settings, 'data_dir', '')}:{key}"


def clear_sidecar_cache() -> None:
    with _CACHE_LOCK:
        _CACHE.clear()


def _empty() -> dict[str, Any]:
    return {"v": 1, "updatedAt": None, "items": {}}


def _try_load(settings) -> dict[str, Any] | None:
    key = _sidecar_key(settings)
    if not key:
        return None
    cache_key = _cache_key(settings, key)
    now_ts = time.time()
    with _CACHE_LOCK:
        hit = _CACHE.get(cache_key)
        if hit and now_ts - hit[0] < _CACHE_TTL_SECONDS:
            return copy.deepcopy(hit[1])
    try:
        raw = object_storage.read_object(settings, key)
        data = json.loads(raw.decode("utf-8"))
        if not isinstance(data, dict) or not isinstance(data.get("items"), dict):
            return None
        data.setdefault("v", 1)
        with _CACHE_LOCK:
            _CACHE[cache_key] = (time.time(), copy.deepcopy(data))
        return data
    except Exception:
        return None


def _load(settings) -> dict[str, Any]:
    return _try_load(settings) or _empty()


def _save(settings, data: dict[str, Any]) -> None:
    key = _sidecar_key(settings)
    if not key:
        return
    data["v"] = 1
    data["updatedAt"] = int(time.time() * 1000)
    payload = json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    object_storage.save_object(settings, key, payload)
    with _CACHE_LOCK:
        _CACHE[_cache_key(settings, key)] = (time.time(), copy.deepcopy(data))


def _to_item(row: BookProgress | None) -> dict[str, Any]:
    if row is None:
        return {}
    return {
        "bookId": row.book_id,
        "status": row.status or "unread",
        "progress": row.progress or 0,
        "readCfi": row.read_cfi,
        "readCfiVersion": row.read_cfi_version,
        "readChapter": row.read_chapter,
        "lastReadAt": row.last_read_at,
        "finishedAt": row.finished_at,
        "updateTime": row.update_time.isoformat() if row.update_time else None,
    }


def _merge_item(old: dict[str, Any], new: dict[str, Any]) -> dict[str, Any]:
    merged = dict(old or {})
    # explicit patch wins for included keys (None means clear)
    for k, v in (new or {}).items():
        merged[k] = v
    # conflict guard: if existing record is newer, keep its position/status fields
    old_ts = int((old or {}).get("lastReadAt") or 0)
    new_ts = int((new or {}).get("lastReadAt") or 0)
    if old_ts > new_ts and new_ts > 0:
        for k in ("status", "progress", "readCfi", "readCfiVersion", "readChapter", "lastReadAt", "finishedAt"):
            if k in (old or {}):
                merged[k] = old.get(k)
    return merged


def _row_from_item(key: str, it: dict[str, Any]) -> BookProgress:
    return BookProgress(
        book_key=key,
        book_id=it.get("bookId"),
        status=it.get("status") or "unread",
        progress=it.get("progress") or 0,
        read_cfi=it.get("readCfi"),
        read_cfi_version=it.get("readCfiVersion"),
        read_chapter=it.get("readChapter"),
        last_read_at=it.get("lastReadAt"),
        finished_at=it.get("finishedAt"),
        update_time=now(),
    )


def _seed_from_db_if_missing(settings, db) -> dict[str, Any]:
    key = _sidecar_key(settings)
    if not key or db is None:
        return _load(settings)
    loaded = _try_load(settings)
    if loaded is not None:
        return loaded
    # one-time seed: DB -> sidecar (then sidecar becomes source of truth)
    data = _empty()
    try:
        rows = db.query(BookProgress).all()
    except Exception:
        rows = []
    for row in rows:
        data.setdefault("items", {})[row.book_key] = _to_item(row)
    if data["items"]:
        try:
            _save(settings, data)
        except Exception:
            pass
    return data


def get_progress_map(settings, keys: list[str], db=None) -> dict[str, BookProgress]:
    if not keys:
        return {}
    data = _seed_from_db_if_missing(settings, db) if db is not None else _load(settings)
    items = data.get("items") or {}
    out: dict[str, BookProgress] = {}
    for key in keys:
        it = items.get(key)
        if not isinstance(it, dict):
            continue
        out[key] = _row_from_item(key, it)
    return out


def get_progress(settings, key: str, db=None) -> BookProgress | None:
    return get_progress_map(settings, [key], db=db).get(key)


def upsert_progress(settings, db, key: str, book_id: str | None, patch: dict[str, Any]) -> BookProgress:
    # sidecar (cross-device source of truth)
    with _WRITE_LOCK:
        data = _load(settings)
        items = data.setdefault("items", {})
        current = items.get(key) if isinstance(items.get(key), dict) else {}
        merged = _merge_item(current, {"bookId": book_id, **patch})
        if book_id and not merged.get("bookId"):
            merged["bookId"] = book_id
        items[key] = merged
        try:
            _save(settings, data)
        except Exception:
            # sidecar failure should not break local operation; DB mirror still keeps local state
            pass

    # DB mirror for compatibility / existing tests / offline fallback
    row = db.get(BookProgress, key)
    if row is None:
        row = BookProgress(book_key=key, book_id=book_id, status="unread", progress=0, update_time=now())
        db.add(row)
    if book_id:
        row.book_id = book_id
    for field, col in (
        ("status", "status"),
        ("progress", "progress"),
        ("readCfi", "read_cfi"),
        ("readCfiVersion", "read_cfi_version"),
        ("readChapter", "read_chapter"),
        ("lastReadAt", "last_read_at"),
        ("finishedAt", "finished_at"),
    ):
        if field in patch and patch[field] is not None:
            setattr(row, col, patch[field])
    row.update_time = now()
    db.flush()
    return row


def rename_progress_key(settings, db, old_key: str, new_key: str, book_id: str | None = None) -> None:
    if not old_key or not new_key or old_key == new_key:
        return
    with _WRITE_LOCK:
        data = _seed_from_db_if_missing(settings, db) if db is not None else _load(settings)
        items = data.setdefault("items", {})
        current = items.pop(old_key, None)
        if isinstance(current, dict):
            if book_id:
                current["bookId"] = book_id
            target = items.get(new_key) if isinstance(items.get(new_key), dict) else {}
            items[new_key] = _merge_item(target, current)
            try:
                _save(settings, data)
            except Exception:
                pass
    old_row = db.get(BookProgress, old_key)
    if old_row is not None:
        new_row = db.get(BookProgress, new_key)
        if new_row is None:
            new_row = BookProgress(book_key=new_key, book_id=book_id or old_row.book_id, update_time=now())
            db.add(new_row)
        elif book_id:
            new_row.book_id = book_id
        for attr in (
            "book_id",
            "status",
            "progress",
            "read_cfi",
            "read_cfi_version",
            "read_chapter",
            "last_read_at",
            "finished_at",
        ):
            value = getattr(old_row, attr)
            if value is not None or attr == "book_id":
                setattr(new_row, attr, value)
        new_row.update_time = now()
        db.delete(old_row)
        db.flush()


def delete_progress(settings, db, key: str) -> None:
    with _WRITE_LOCK:
        data = _load(settings)
        items = data.get("items")
        if isinstance(items, dict) and key in items:
            items.pop(key, None)
            try:
                _save(settings, data)
            except Exception:
                pass
    row = db.get(BookProgress, key)
    if row is not None:
        db.delete(row)
        db.flush()
