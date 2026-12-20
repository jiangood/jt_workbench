from __future__ import annotations

import re
import urllib.parse
from datetime import date, datetime
from zoneinfo import ZoneInfo

from sqlalchemy import select

from open_admin import BusinessException
from open_admin.core.files import confirm_temp_files
from open_admin.core.utils import friendly_past_time, now
from open_admin.models import SysFile, uuid7
from jt_workbench.models import Note, NoteFolder, NoteState
from jt_workbench.services import note_files
from jt_workbench.services.note_crypto import decrypt_content, encrypt_content
from jt_workbench.util import audit_fields, dt

SUMMARY_MAX_LENGTH = 80
PASSWORD_MIN_LENGTH = 4
PASSWORD_MAX_LENGTH = 128
JOIN_TABLE = "note"
SHANGHAI = ZoneInfo("Asia/Shanghai")
_WEEKDAY_CN = ("一", "二", "三", "四", "五", "六", "日")

_IMAGE_RE = re.compile(r"!\[([^\]]*)]\([^)]*\)")
_LINK_RE = re.compile(r"\[([^\]]*)]\([^)]*\)")
_FENCE_RE = re.compile(r"(?m)^\s{0,3}(?:```|~~~).*$")
_HEADING_RE = re.compile(r"(?m)^\s{0,3}#{1,6}\s+")
_BLOCKQUOTE_RE = re.compile(r"(?m)^\s{0,3}>\s?")
_LIST_RE = re.compile(r"(?m)^\s{0,3}(?:[-*+]|\d+[.)])\s+(?:\[[ xX]]\s+)?")
_TABLE_SEP_RE = re.compile(r"(?m)^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$")
_INLINE_CODE_RE = re.compile(r"`+([^`]*)`+")
_STRONG_RE = re.compile(r"(\*\*|__|~~)(.+?)\1")
_EMPHASIS_RE = re.compile(r"(?<!\w)([*_])(?!\s)(.+?)(?<!\s)\1(?!\w)")
_HTML_TAG_RE = re.compile(r"(?s)<[^>]*>")
_WHITESPACE_RE = re.compile(r"\s+")
_URL_JUNK_RE = re.compile(r"[\s\x00-\x1f\x7f]")


def markdown_summary(markdown: str | None, limit: int = SUMMARY_MAX_LENGTH) -> str:
    if not markdown or limit <= 0:
        return ""
    text = markdown.replace("\r\n", "\n").replace("\r", "\n")
    text = _FENCE_RE.sub("", text)
    text = _IMAGE_RE.sub(lambda m: m.group(1), text)
    text = _LINK_RE.sub(lambda m: m.group(1), text)
    text = _HTML_TAG_RE.sub(" ", text)
    text = _TABLE_SEP_RE.sub("", text)
    text = _HEADING_RE.sub("", text)
    text = _BLOCKQUOTE_RE.sub("", text)
    text = _LIST_RE.sub("", text)
    text = _INLINE_CODE_RE.sub(lambda m: m.group(1), text)
    text = _STRONG_RE.sub(lambda m: m.group(2), text)
    text = _EMPHASIS_RE.sub(lambda m: m.group(2), text)
    text = text.replace("|", " ")
    text = _WHITESPACE_RE.sub(" ", text).strip()
    if len(text) <= limit:
        return text
    return text[:limit] + "…"


def split_object_names(value: str | None) -> list[str]:
    seen: list[str] = []
    if not value:
        return seen
    for part in str(value).split(","):
        name = part.strip()
        if name and ".." not in name and name not in seen:
            seen.append(name)
    return seen


def clean_attachments(value: str | None) -> str | None:
    names = split_object_names(value)
    return ",".join(names) if names else None


def default_note_title(day: date | None = None) -> str:
    """标题留空时生成「年月日 星期」格式的默认标题。"""
    day = day or datetime.now(SHANGHAI).date()
    return f"{day.year}年{day.month}月{day.day}日 星期{_WEEKDAY_CN[day.weekday()]}"


def _blank_to_null(value) -> str | None:
    if value is None:
        return None
    text = str(value).strip()
    return text or None


def normalize_source_url(value: str | None) -> str | None:
    url = _blank_to_null(value)
    if url is None:
        return None
    url = _URL_JUNK_RE.sub("", url)
    if not url:
        return None
    if url.startswith("//"):
        url = "https:" + url
    elif not re.match(r"(?i)^https?://", url):
        url = "https://" + url
    if len(url) > 1024:
        raise BusinessException("原文链接过长")
    return url


def _require_input_password(value: str | None) -> str:
    password = "" if value is None else str(value)
    if not password.strip():
        raise BusinessException("请输入笔记密码")
    if len(password) > PASSWORD_MAX_LENGTH:
        raise BusinessException(f"加密密码不能超过 {PASSWORD_MAX_LENGTH} 位")
    return password


def _require_password(value: str | None) -> str:
    password = "" if value is None else str(value)
    if len(password) < PASSWORD_MIN_LENGTH:
        raise BusinessException(f"加密密码至少 {PASSWORD_MIN_LENGTH} 位")
    if len(password) > PASSWORD_MAX_LENGTH:
        raise BusinessException(f"加密密码不能超过 {PASSWORD_MAX_LENGTH} 位")
    return password


def _first_non_blank(first: str | None, second: str | None) -> str | None:
    return second if not _blank_to_null(first) else first


_NOTE_FILE_REF_RE = re.compile(r"/api/note/file/([^)\s\"'<>]+)")
_LEGACY_FILE_REF_RE = re.compile(r"(?<![A-Za-z0-9_])/file/([A-Za-z0-9_.\-/]+)")


def _content_refs(content: str | None) -> list[str]:
    if not content:
        return []
    refs: list[str] = []
    for pattern in (_NOTE_FILE_REF_RE, _LEGACY_FILE_REF_RE):
        for match in pattern.finditer(content):
            raw = match.group(1)
            name = urllib.parse.unquote(raw).rstrip("./")
            if name and ".." not in name and name not in refs:
                refs.append(name)
    return refs


def _all_refs(row: Note) -> list[str]:
    names = _content_refs(row.content)
    for name in split_object_names(row.attachments):
        if name not in names:
            names.append(name)
    return names


def _delete_file_refs(db, settings, refs: list[str], *, note_id: str | None = None) -> int:
    names = [name for name in dict.fromkeys(refs) if name]
    if not names:
        return 0
    rows = db.execute(select(SysFile).where(SysFile.object_name.in_(names))).scalars().all()
    removable: list[SysFile] = []
    for row in rows:
        if row.join_table and row.join_table != JOIN_TABLE:
            continue
        if note_id and row.join_id and row.join_id != note_id:
            continue
        removable.append(row)
    return note_files.delete_rows(db, settings, removable)


def _normalize(row: Note) -> None:
    row.content = _blank_to_null(row.content)
    row.attachments = clean_attachments(row.attachments)
    row.source_url = normalize_source_url(row.source_url)


def _is_encrypted(row: Note | None) -> bool:
    return row is not None and bool(row.encrypted)


def _get_state(db, note_id: str | None, *, create: bool = False) -> NoteState | None:
    if not note_id:
        return None
    state = db.execute(select(NoteState).where(NoteState.note_id == note_id)).scalars().first()
    if state is None and create:
        state = NoteState(id=uuid7(), note_id=note_id, starred=False, create_time=now(), update_time=now())
        db.add(state)
        db.flush()
    return state


def _is_trashed(db, note_id: str | None) -> bool:
    state = _get_state(db, note_id)
    return state is not None and state.deleted_at is not None


def _lock_note(row: Note, password: str) -> None:
    row.encrypted_data = encrypt_content(row.content, password)
    row.encrypted = True
    row.content = None


def serialize_note(row: Note, *, mask: bool = False) -> dict:
    data = audit_fields(row)
    data.update(
        {
            "title": row.title,
            "content": None if mask and _is_encrypted(row) else row.content,
            "attachments": row.attachments,
            "folderId": row.folder_id,
            "readState": row.read_state,
            "category": row.category,
            "sourceType": row.source_type,
            "sourceTopicId": row.source_topic_id,
            "sourceUrl": row.source_url,
            "encrypted": bool(row.encrypted),
            "encryptedData": None,
            "starred": False,
            "deletedAt": None,
            "folderName": None,
            "attachmentFiles": [],
        }
    )
    return data


def enrich(db, row: Note, data: dict) -> None:
    state = _get_state(db, row.id)
    data["starred"] = bool(state and state.starred)
    data["deletedAt"] = dt(state.deleted_at) if state is not None else None

    folder_id = _blank_to_null(row.folder_id)
    if folder_id:
        folder = db.get(NoteFolder, folder_id)
        data["folderName"] = folder.name if folder else None
    else:
        data["folderName"] = None

    files: list[dict] = []
    for object_name in split_object_names(row.attachments):
        file_row = db.execute(
            select(SysFile).where(SysFile.object_name == object_name)
        ).scalars().first()
        name = None
        size = None
        if file_row is not None:
            name = file_row.origin_name
            size = file_row.size
        if not name:
            name = object_name.rsplit("/", 1)[-1]
        files.append({"objectName": object_name, "name": name, "size": size})
    data["attachmentFiles"] = files


def info(db, note_id: str | None) -> dict | None:
    if not note_id:
        return None
    row = db.get(Note, note_id)
    if row is None or _is_trashed(db, note_id):
        return None
    data = serialize_note(row, mask=True)
    enrich(db, row, data)
    return data


def unlock(db, note_id: str | None, password: str | None) -> dict | None:
    if not note_id:
        return None
    row = db.get(Note, note_id)
    if row is None or _is_trashed(db, note_id):
        return None
    data = serialize_note(row)
    if _is_encrypted(row):
        content = decrypt_content(row.encrypted_data, _require_input_password(password))
        data["content"] = content
        data["encryptedData"] = None
    enrich(db, row, data)
    return data


def create(db, payload: dict, settings=None) -> dict:
    payload = payload or {}
    row = Note(
        id=uuid7(),
        title=_blank_to_null(payload.get("title")) or default_note_title(),
        content=payload.get("content"),
        attachments=payload.get("attachments"),
        folder_id=_blank_to_null(payload.get("folderId")),
        read_state=payload.get("readState") if payload.get("readState") is not None else 0,
        category=payload.get("category"),
        source_type=_blank_to_null(payload.get("sourceType")),
        source_topic_id=_blank_to_null(payload.get("sourceTopicId")),
        source_url=payload.get("sourceUrl"),
        encrypted=bool(payload.get("encrypted")),
        create_time=now(),
        update_time=now(),
    )
    _normalize(row)
    db.add(row)
    db.flush()
    confirm_temp_files(db, JOIN_TABLE, row.id, _all_refs(row))
    if row.encrypted:
        password = _require_password(_first_non_blank(payload.get("newPassword"), payload.get("password")))
        _lock_note(row, password)
        db.flush()
    return serialize_note(row)


def update(db, payload: dict, settings=None) -> dict | None:
    payload = payload or {}
    note_id = payload.get("id")
    if not note_id:
        return None
    row = db.get(Note, note_id)
    if row is None or _is_trashed(db, note_id):
        return None
    was_encrypted = _is_encrypted(row)
    if was_encrypted:
        password = _require_input_password(payload.get("password"))
        row.content = decrypt_content(row.encrypted_data, password)

    old_refs = _all_refs(row)

    row.title = _blank_to_null(payload.get("title")) or default_note_title()
    row.folder_id = _blank_to_null(payload.get("folderId"))
    row.content = payload.get("content")
    row.attachments = payload.get("attachments")
    row.source_url = payload.get("sourceUrl")
    if payload.get("readState") is not None:
        row.read_state = payload.get("readState")
    if payload.get("category") is not None:
        row.category = payload.get("category")
    _normalize(row)

    new_refs = _all_refs(row)
    removed_refs = [name for name in old_refs if name not in new_refs]
    if removed_refs and settings is not None:
        _delete_file_refs(db, settings, removed_refs, note_id=row.id)

    requested = payload.get("encrypted")
    target_encrypted = bool(requested) if requested is not None else was_encrypted
    row.encrypted = target_encrypted
    if target_encrypted:
        new_password = payload.get("newPassword")
        if _blank_to_null(new_password) is None:
            target_password = _require_password(payload.get("password"))
        else:
            target_password = _require_password(new_password)
        db.flush()
        confirm_temp_files(db, JOIN_TABLE, row.id, _all_refs(row))
        _lock_note(row, target_password)
    else:
        row.encrypted = False
        row.encrypted_data = None
        db.flush()
        confirm_temp_files(db, JOIN_TABLE, row.id, _all_refs(row))
    row.update_time = now()
    db.flush()
    return serialize_note(row)


def _discard_note_files(db, row: Note, settings=None) -> None:
    if settings is None:
        return
    refs = _all_refs(row)
    rows = db.execute(
        select(SysFile).where(
            (SysFile.join_table == JOIN_TABLE) & (SysFile.join_id == row.id)
        )
    ).scalars().all()
    names = {row_obj.object_name for row_obj in rows if row_obj.object_name}
    targets = list(rows)
    for name in refs:
        if name in names:
            continue
        file_row = db.execute(select(SysFile).where(SysFile.object_name == name)).scalars().first()
        if file_row is not None and (not file_row.join_table or file_row.join_table == JOIN_TABLE):
            targets.append(file_row)
    note_files.delete_rows(db, settings, targets)


def delete(db, note_id: str | None) -> None:
    """移入回收站（软删除），可在回收站恢复或彻底删除。"""
    if not note_id:
        return
    row = db.get(Note, note_id)
    if row is None:
        return
    state = _get_state(db, note_id, create=True)
    if state.deleted_at is None:
        state.deleted_at = now()
        state.update_time = now()
        db.flush()


def restore(db, note_id: str | None) -> dict | None:
    if not note_id:
        return None
    row = db.get(Note, note_id)
    if row is None:
        return None
    state = _get_state(db, note_id)
    if state is None or state.deleted_at is None:
        return None
    state.deleted_at = None
    state.update_time = now()
    db.flush()
    return info(db, note_id)


def purge(db, note_id: str | None, settings=None) -> bool:
    """彻底删除回收站中的笔记（物理删除），同时清理附件/正文图片引用。"""
    if not note_id:
        return False
    row = db.get(Note, note_id)
    state = _get_state(db, note_id)
    if row is None:
        if state is not None:
            db.delete(state)
            db.flush()
        return False
    if state is None or state.deleted_at is None:
        return False
    _discard_note_files(db, row, settings)
    db.delete(state)
    db.delete(row)
    db.flush()
    return True


def clear_trash(db, settings=None) -> int:
    note_ids = list(
        db.execute(select(NoteState.note_id).where(NoteState.deleted_at.is_not(None))).scalars().all()
    )
    purged = 0
    for note_id in note_ids:
        if purge(db, note_id, settings):
            purged += 1
    # 清理已不存在笔记的孤儿状态
    existing_ids = set(db.execute(select(Note.id)).scalars().all())
    for state in db.execute(select(NoteState)).scalars().all():
        if state.note_id not in existing_ids:
            db.delete(state)
    db.flush()
    return purged


def set_star(db, note_id: str | None, starred: bool | None = None) -> dict | None:
    if not note_id:
        return None
    row = db.get(Note, note_id)
    if row is None or _is_trashed(db, note_id):
        return None
    state = _get_state(db, note_id, create=True)
    state.starred = (not bool(state.starred)) if starred is None else bool(starred)
    state.update_time = now()
    db.flush()
    return {"id": note_id, "starred": bool(state.starred)}


def to_list_item(row: Note, state: NoteState | None = None) -> dict:
    encrypted = _is_encrypted(row)
    updated = row.update_time
    deleted_at = state.deleted_at if state is not None else None
    return {
        "id": row.id,
        "title": row.title,
        "folderId": row.folder_id,
        "contentSummary": "" if encrypted else markdown_summary(row.content, SUMMARY_MAX_LENGTH),
        "readState": row.read_state,
        "category": row.category,
        "updateTime": dt(updated),
        "updateTimeText": friendly_past_time(updated) if updated else None,
        "attachmentCount": len(split_object_names(row.attachments)),
        "sourceUrl": row.source_url,
        "encrypted": encrypted,
        "starred": bool(state and state.starred),
        "deleted": deleted_at is not None,
        "deletedAt": dt(deleted_at) if deleted_at is not None else None,
    }


def serialize_folder(row: NoteFolder) -> dict:
    data = audit_fields(row)
    data.update({"name": row.name, "parentId": row.parent_id, "seq": row.seq})
    return data
