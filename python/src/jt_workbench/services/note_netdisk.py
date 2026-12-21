from __future__ import annotations

import base64
import json
import logging
import re
import threading
import time
from datetime import datetime
from typing import Any

from sqlalchemy import select

from open_admin.core.config_specs import ConfigService
from open_admin.models import uuid7
from jt_workbench.models import Note, NoteFolder, NoteState
from jt_workbench.services import object_storage
from jt_workbench.services.note_crypto import decrypt, encrypt

NOTES_FOLDER = "笔记"
NOTES_KEY_PREFIX = f"{object_storage.KEY_PREFIX}{NOTES_FOLDER}/"
INDEX_KEY = f"{NOTES_KEY_PREFIX}.jt/index.json"
META_PREFIX = "<!-- jt-note-meta: "
META_SUFFIX = " -->"
_BAD_NAME_RE = re.compile(r'[\\/:*?"<>|\x00-\x1f]')
_LOCK = threading.RLock()
_INDEX_SIG: dict[str, tuple[int, int]] = {}
logger = logging.getLogger(__name__)


def _active(settings) -> bool:
    try:
        return object_storage.backend_type(settings) == "BAIDU"
    except Exception:
        return False


def _password(db, settings) -> str:
    if db is None:
        return ""
    try:
        value = ConfigService(db, settings).get_string("note.encrypt-password")
    except Exception:
        value = None
    return (value or "").strip()


def _iso(value) -> str | None:
    if value is None:
        return None
    if isinstance(value, datetime):
        return value.isoformat(timespec="seconds")
    return str(value)


def _safe_segment(value, fallback: str) -> str:
    text = _BAD_NAME_RE.sub("_", str(value or "")).strip().strip(".")
    return text[:80] or fallback


def _folder_map(db) -> dict[str, NoteFolder]:
    return {row.id: row for row in db.execute(select(NoteFolder).order_by(NoteFolder.seq, NoteFolder.name)).scalars().all()}


def _folder_path(folder_id: str | None, folders: dict[str, NoteFolder]) -> str:
    parts: list[str] = []
    seen: set[str] = set()
    current = folder_id
    while current and current in folders and current not in seen:
        seen.add(current)
        folder = folders[current]
        parts.append(_safe_segment(folder.name, "未命名目录"))
        current = folder.parent_id
    parts.reverse()
    return "/".join(parts)


def _note_key(row: Note, folders: dict[str, NoteFolder]) -> str:
    folder_path = _folder_path(row.folder_id, folders)
    title = _safe_segment(row.title, "无标题")
    name = f"{title}-{str(row.id)[:8]}.md"
    if folder_path:
        return f"{NOTES_KEY_PREFIX}{folder_path}/{name}"
    return f"{NOTES_KEY_PREFIX}{name}"


def _sig_cache_key(settings) -> str:
    return str(getattr(settings, "data_dir", ""))


def _index_sig(settings) -> tuple[int, int] | None:
    try:
        meta = object_storage.remote_meta(settings, INDEX_KEY)
    except Exception:
        return None
    if not isinstance(meta, dict) or int(meta.get("errno") or 0) != 0:
        return None
    try:
        mtime = int(meta.get("server_mtime") or meta.get("server_ctime") or 0)
        size = int(meta.get("size") or 0)
    except (TypeError, ValueError):
        return None
    return (mtime, size)


def _remember_index_sig(settings) -> None:
    sig = _index_sig(settings)
    if sig is not None:
        _INDEX_SIG[_sig_cache_key(settings)] = sig


def _empty_index() -> dict[str, Any]:
    return {"v": 1, "updatedAt": None, "folders": [], "notes": {}}


def _load_index(settings) -> dict[str, Any]:
    try:
        if not object_storage.object_exists(settings, INDEX_KEY):
            return _empty_index()
        raw = object_storage.read_object(settings, INDEX_KEY)
        data = json.loads(raw.decode("utf-8"))
        if not isinstance(data, dict) or not isinstance(data.get("notes"), dict):
            return _empty_index()
        data.setdefault("v", 1)
        data.setdefault("folders", [])
        return data
    except Exception:
        return _empty_index()


def _save_index(settings, index: dict[str, Any]) -> None:
    has_notes = bool(index.get("notes"))
    has_folders = bool(index.get("folders"))
    if not has_notes and not has_folders:
        try:
            if object_storage.object_exists(settings, INDEX_KEY):
                object_storage.delete_object(settings, INDEX_KEY)
        except Exception:
            pass
        _INDEX_SIG.pop(_sig_cache_key(settings), None)
        return
    index["v"] = 1
    index["updatedAt"] = int(time.time() * 1000)
    payload = json.dumps(index, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    object_storage.save_object(settings, INDEX_KEY, payload)
    _remember_index_sig(settings)


def _meta(row: Note, state: NoteState | None, file_key: str) -> dict[str, Any]:
    return {
        "id": row.id,
        "title": row.title,
        "folderId": row.folder_id,
        "readState": row.read_state,
        "category": row.category,
        "sourceType": row.source_type,
        "sourceTopicId": row.source_topic_id,
        "sourceUrl": row.source_url,
        "attachments": row.attachments,
        "encrypted": bool(row.encrypted),
        "encryptedData": row.encrypted_data if row.encrypted else None,
        "starred": bool(state and state.starred),
        "deletedAt": _iso(state.deleted_at) if state is not None else None,
        "createTime": _iso(row.create_time),
        "updateTime": _iso(row.update_time),
        "file": file_key,
    }


def _serialize_payload(row: Note, meta: dict[str, Any], password: str) -> bytes:
    content = "" if row.encrypted else (row.content or "")
    if password:
        payload = json.dumps({"meta": meta, "content": content}, ensure_ascii=False, separators=(",", ":"))
        return encrypt(payload, password).encode("utf-8")
    header = base64.b64encode(
        json.dumps(meta, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    ).decode("ascii")
    text = f"{META_PREFIX}{header}{META_SUFFIX}\n{content}"
    return text.encode("utf-8")


def _decode_file(settings, key: str, password: str = "") -> dict[str, Any] | None:
    """读取/解密单个网盘笔记文件（供后续客户端直读与测试使用）。"""
    try:
        # 以网盘远端内容为准，避免本地缓存掩盖其他端的修改
        object_storage.forget_cached_key(settings, key)
        raw = object_storage.read_object(settings, key).decode("utf-8")
    except Exception:
        return None
    if raw.startswith("v1:"):
        if not password:
            return None
        try:
            raw = decrypt(raw, password)
        except Exception:
            return None
        try:
            data = json.loads(raw)
        except ValueError:
            return None
        if not isinstance(data, dict):
            return None
        meta = data.get("meta") if isinstance(data.get("meta"), dict) else {}
        return {"meta": meta, "content": data.get("content") or ""}
    if not raw.startswith(META_PREFIX) or META_SUFFIX not in raw:
        return {"meta": {}, "content": raw}
    first_line, _, body = raw.partition("\n")
    encoded = first_line[len(META_PREFIX):]
    if META_SUFFIX in encoded:
        encoded = encoded[: encoded.index(META_SUFFIX)]
    try:
        meta = json.loads(base64.b64decode(encoded).decode("utf-8"))
    except Exception:
        meta = {}
    return {"meta": meta if isinstance(meta, dict) else {}, "content": body}


def _folder_entry(folder: NoteFolder) -> dict[str, Any]:
    return {
        "id": folder.id,
        "name": folder.name,
        "parentId": folder.parent_id,
        "seq": folder.seq,
    }


def _sync_locked(settings, db, note_ids: list[str] | None = None) -> dict[str, Any]:
    old_index = _load_index(settings)
    old_notes = old_index.get("notes") if isinstance(old_index.get("notes"), dict) else {}
    folders = _folder_map(db)
    states = {state.note_id: state for state in db.execute(select(NoteState)).scalars().all()}
    if note_ids is None:
        rows = list(db.execute(select(Note)).scalars().all())
    else:
        rows = [row for row in (db.get(Note, note_id) for note_id in note_ids) if row is not None]

    password = _password(db, settings)
    index: dict[str, Any] = {
        "v": 1,
        "updatedAt": None,
        "folders": [_folder_entry(folder) for folder in folders.values()],
        "notes": dict(old_notes) if note_ids is not None else {},
    }

    written = 0
    removed = 0
    written_ids: set[str] = set()

    def _remove_file(key: str | None) -> None:
        nonlocal removed
        if not key:
            return
        try:
            if object_storage.object_exists(settings, key):
                object_storage.delete_object(settings, key)
                removed += 1
        except Exception:
            pass

    for row in rows:
        state = states.get(row.id)
        target_key = _note_key(row, folders)
        old_meta = old_notes.get(row.id) if isinstance(old_notes.get(row.id), dict) else None
        old_file = old_meta.get("file") if old_meta else None
        meta = _meta(row, state, target_key)
        try:
            payload = _serialize_payload(row, meta, password)
            object_storage.save_object(settings, target_key, payload)
            written += 1
            written_ids.add(row.id)
            if old_file and old_file != target_key:
                _remove_file(old_file)
            index["notes"][row.id] = meta
        except Exception:
            logger.exception("导出笔记到百度网盘失败：%s", row.id)
            if old_meta:
                index["notes"][row.id] = old_meta

    if note_ids is None:
        old_files = {
            meta.get("file")
            for meta in old_notes.values()
            if isinstance(meta, dict) and meta.get("file")
        }
        new_files = {
            meta.get("file")
            for meta in index["notes"].values()
            if isinstance(meta, dict) and meta.get("file")
        }
        for stale in old_files - new_files:
            _remove_file(stale)
    else:
        for note_id in note_ids:
            if note_id in written_ids:
                continue
            old_meta = old_notes.get(note_id) if isinstance(old_notes.get(note_id), dict) else None
            if old_meta:
                _remove_file(old_meta.get("file"))
                index["notes"].pop(note_id, None)

    _save_index(settings, index)
    return {
        "notes": len(index["notes"]),
        "written": written,
        "removed": removed,
        "encrypted": bool(password),
    }


def sync_all(settings, db) -> dict[str, Any]:
    if not _active(settings):
        return {"skipped": True}
    with _LOCK:
        return _sync_locked(settings, db, None)


def sync_note(settings, db, note_id: str | None) -> dict[str, Any]:
    if not note_id or not _active(settings):
        return {"skipped": True}
    with _LOCK:
        return _sync_locked(settings, db, [note_id])


def _parse_dt(value: Any) -> datetime | None:
    if value is None:
        return None
    if isinstance(value, datetime):
        return value
    text = str(value).strip()
    if not text:
        return None
    try:
        return datetime.fromisoformat(text)
    except ValueError:
        return None


def _dt_text(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, datetime):
        return value.isoformat(timespec="seconds")
    return str(value)


def import_all(settings, db, *, replace: bool = False) -> dict[str, Any]:
    """从网盘「笔记」目录索引 + Markdown 文件恢复/更新到后端缓存表；可重复执行。"""
    if not _active(settings):
        return {"skipped": True}
    with _LOCK:
        object_storage.forget_cached_key(settings, INDEX_KEY)
        index = _load_index(settings)
        if not index.get("notes") and not index.get("folders"):
            return {"notes": 0, "folders": 0, "skipped": True}
        password = _password(db, settings)

        folders_count = 0
        for item in index.get("folders") or []:
            if not isinstance(item, dict) or not item.get("id"):
                continue
            folder = db.get(NoteFolder, item["id"])
            if folder is None:
                folder = NoteFolder(id=str(item["id"]))
                db.add(folder)
            folder.name = item.get("name")
            folder.parent_id = item.get("parentId")
            folder.seq = item.get("seq")
            folders_count += 1

        notes_count = 0
        for note_id, meta in (index.get("notes") or {}).items():
            if not isinstance(meta, dict):
                continue
            file_key = str(meta.get("file") or "")
            parsed = _decode_file(settings, file_key, password) if file_key else None
            if parsed is None:
                continue
            file_content = parsed.get("content") or ""
            row = db.get(Note, note_id)
            meta_update = _dt_text(meta.get("updateTime"))
            if row is not None and not replace and meta_update and _dt_text(row.update_time) > meta_update:
                # 本地缓存更新（上次同步失败）时保留本地版本
                continue
            if row is None:
                row = Note(id=str(note_id))
                db.add(row)
            row.title = meta.get("title")
            row.folder_id = meta.get("folderId")
            row.read_state = meta.get("readState")
            row.category = meta.get("category")
            row.source_type = meta.get("sourceType")
            row.source_topic_id = meta.get("sourceTopicId")
            row.source_url = meta.get("sourceUrl")
            row.attachments = meta.get("attachments")
            if meta.get("encrypted") or meta.get("encryptedData"):
                row.encrypted = True
                row.encrypted_data = meta.get("encryptedData")
                row.content = None
            else:
                row.encrypted = False
                row.encrypted_data = None
                row.content = file_content
            row.create_time = _parse_dt(meta.get("createTime"))
            row.update_time = _parse_dt(meta.get("updateTime"))
            notes_count += 1

            state = db.execute(select(NoteState).where(NoteState.note_id == str(note_id))).scalars().first()
            if state is None:
                state = NoteState(id=uuid7(), note_id=str(note_id), create_time=datetime.now(), update_time=datetime.now())
                db.add(state)
            state.starred = bool(meta.get("starred"))
            state.deleted_at = _parse_dt(meta.get("deletedAt"))

        old_ids = {str(note_id) for note_id in (index.get("notes") or {}).keys()}
        if replace:
            for row in db.execute(select(Note)).scalars().all():
                if row.id not in old_ids:
                    db.delete(row)
            known_folder_ids = {str(item.get("id")) for item in (index.get("folders") or []) if isinstance(item, dict)}
            for folder in db.execute(select(NoteFolder)).scalars().all():
                if folder.id not in known_folder_ids:
                    db.delete(folder)
        db.flush()
        return {"notes": notes_count, "folders": folders_count}


def refresh_if_changed(settings, db) -> bool:
    """读取前检查网盘索引是否被其他端更新；有变化才导入（网盘为真源，本地表为缓存）。"""
    if not _active(settings):
        return False
    sig = _index_sig(settings)
    if sig is None:
        return False
    cache_key = _sig_cache_key(settings)
    with _LOCK:
        if _INDEX_SIG.get(cache_key) == sig:
            return False
        result = import_all(settings, db)
        _INDEX_SIG[cache_key] = sig
        return bool(result.get("notes") or result.get("folders"))
