from __future__ import annotations

import hashlib
import mimetypes
from datetime import datetime
from pathlib import Path

from sqlalchemy import select

from open_admin import BusinessException
from open_admin.core.files import BLOCKED_SUFFIXES
from open_admin.core.utils import now
from open_admin.models import SysFile, uuid7
from jt_workbench.services import object_storage

# SysFile.extra3 保存实际存储 key；SysFile.object_name 保持为稳定的逻辑引用，
# 这样笔记正文里的 /file/<objectName> 与附件列表在迁移后不需要改写（含加密笔记）。
STORAGE_KEY_FIELD = "extra3"


def storage_key(row: SysFile | None) -> str:
    if row is None:
        return ""
    return str(getattr(row, STORAGE_KEY_FIELD, None) or row.object_name or "").strip()


def _validate_suffix(original: str | None, settings) -> str:
    suffix = ""
    name = str(original or "").strip()
    if "." in name:
        suffix = name.rsplit(".", 1)[1]
    suffix = suffix.strip().lower()
    if not suffix:
        raise BusinessException("解析后缀失败")
    if suffix in BLOCKED_SUFFIXES:
        raise BusinessException(f"文件类型{suffix}不允许上传")
    allowed = getattr(settings, "allowed_upload_exts", None)
    if allowed is not None and suffix not in allowed:
        raise BusinessException(f"文件格式{suffix}不允许上传")
    return suffix


def _mime_of(original: str | None, suffix: str) -> str:
    if original:
        mime, _ = mimetypes.guess_type(original)
        if mime:
            return mime
    mime, _ = mimetypes.guess_type("x." + suffix)
    return mime or "application/octet-stream"


def _logical_name(suffix: str, is_image: bool) -> str:
    yyyymm = datetime.now().strftime("%Y%m")
    prefix = "note/img" if is_image else "note/file"
    return f"{prefix}/{yyyymm}/{uuid7()}.{suffix}"


def target_key(settings, object_name: str, filename: str | None, *, is_image: bool) -> str:
    """返回逻辑对象名对应的实际存储 key；百度后端使用中文目录，旧后端沿用原 key。"""
    if object_storage.backend_type(settings) != "BAIDU":
        return object_name
    folder = object_storage.namespace_folder("note-image" if is_image else "note-file")
    fallback = str(object_name or "file").rsplit("/", 1)[-1] or "file"
    safe = object_storage.sanitize_object_filename(filename or fallback)
    stem, dot, ext = safe.rpartition(".")
    if not dot:
        stem, ext = safe, ""
    digest = hashlib.sha1(str(object_name).encode("utf-8")).hexdigest()[:8]
    max_stem = max(1, 160 - len(digest) - 1 - (len(ext) + 1 if ext else 0))
    stem = stem[:max_stem].rstrip(" .") or "file"
    name = f"{stem}-{digest}.{ext}" if ext else f"{stem}-{digest}"
    return f"{object_storage.KEY_PREFIX}{folder}/{object_storage.sanitize_object_filename(name)}"


def upload_note_file(
    db,
    settings,
    original_filename: str | None,
    data: bytes,
    *,
    is_image: bool = False,
    is_public: bool = False,
    create_user: str | None = None,
) -> SysFile:
    original = str(original_filename or "file").strip() or "file"
    suffix = _validate_suffix(original, settings)
    max_mb = int(getattr(settings, "max_upload_mb", 0) or 0)
    if max_mb > 0 and len(data) > max_mb * 1024 * 1024:
        raise BusinessException("上传文件过大，请压缩后再试")
    logical = _logical_name(suffix, is_image)
    physical = target_key(settings, logical, original, is_image=is_image)
    object_storage.save_object(settings, physical, data)
    current = now()
    row = SysFile(
        id=uuid7(),
        origin_name=original,
        object_name=logical,
        suffix=suffix,
        size=len(data),
        mime_type=_mime_of(original, suffix),
        type="image" if is_image else None,
        status="TEMP",
        create_time=current,
        update_time=current,
        create_user=create_user,
        update_user=create_user,
    )
    if physical != logical:
        setattr(row, STORAGE_KEY_FIELD, physical)
    db.add(row)
    db.flush()
    return row


def find_row(db, object_name: str | None) -> SysFile | None:
    name = str(object_name or "").strip().lstrip("/")
    if not name:
        return None
    return db.execute(select(SysFile).where(SysFile.object_name == name)).scalars().first()


def is_note_file(db, row: SysFile) -> bool:
    if row is None:
        return False
    if row.join_table == "note":
        return True
    if str(row.object_name or "").startswith("note/"):
        return True
    if not row.object_name:
        return False
    from jt_workbench.models import Note

    pattern = f"%{row.object_name}%"
    found = db.execute(
        select(Note.id).where((Note.content.like(pattern)) | (Note.attachments.like(pattern))).limit(1)
    ).first()
    return found is not None


def read_content(db, settings, object_name: str | None) -> tuple[SysFile, bytes]:
    row = find_row(db, object_name)
    if row is None:
        raise BusinessException("文件不存在")
    key = storage_key(row)
    if not key:
        raise BusinessException("文件不存在")
    return row, object_storage.read_object(settings, key)


def delete_rows(db, settings, rows) -> int:
    removed = 0
    for row in rows:
        if row is None:
            continue
        key = storage_key(row)
        if key:
            try:
                object_storage.delete_object(settings, key)
            except Exception:
                pass
        db.delete(row)
        removed += 1
    if removed:
        db.flush()
    return removed


def source_path_hint(key: str | None) -> str:
    name = str(key or "").strip()
    return name.rsplit("/", 1)[-1] if name else ""


def safe_thumb_key(old_key: str) -> str:
    path = Path(str(old_key or ""))
    suffix = path.suffix
    if not suffix:
        return str(old_key) + ".thumb"
    return str(path.with_suffix(f".thumb{suffix}"))
