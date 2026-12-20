from __future__ import annotations

import mimetypes
import re
import shutil
import urllib.parse
from datetime import datetime

from open_admin import BusinessException
from jt_workbench.services import object_storage, upload_session

_BAD_NAME_RE = re.compile(r'[\\/:*?"<>|\x00-\x1f]')


def require_supported(settings) -> None:
    if object_storage.backend_type(settings) != "BAIDU":
        raise BusinessException("网盘管理需要将「系统参数 → 存储设置 → 默认存储后端」设为 BAIDU 并完成百度网盘授权")


def normalize_dir(path: str | None) -> str:
    """规范化网盘相对目录（根目录为空字符串），拒绝越级/非法路径。"""
    raw = str(path or "").strip().replace("\\", "/")
    if "\x00" in raw:
        raise BusinessException("非法文件路径")
    raw = raw.strip("/")
    if not raw:
        return ""
    parts: list[str] = []
    for segment in raw.split("/"):
        if not segment or segment in (".", ".."):
            raise BusinessException("非法文件路径")
        parts.append(segment)
    return "/".join(parts)


def normalize_path(path: str | None) -> str:
    rel = normalize_dir(path)
    if not rel:
        raise BusinessException("文件路径不能为空")
    return rel


def validate_name(name: str | None) -> str:
    value = str(name or "").strip()
    if not value or value in (".", ".."):
        raise BusinessException("名称不能为空")
    if _BAD_NAME_RE.search(value):
        raise BusinessException('名称不能包含 \\ / : * ? " < > | 等字符')
    if value.endswith(".") or value.endswith(" "):
        raise BusinessException("名称不能以空格或点结尾")
    if len(value) > 160:
        raise BusinessException("名称过长（最多 160 个字符）")
    return value


def split_parent(path: str) -> tuple[str, str]:
    rel = normalize_path(path)
    if "/" in rel:
        parent, name = rel.rsplit("/", 1)
        return parent, name
    return "", rel


def join_path(parent: str, name: str) -> str:
    parent = normalize_dir(parent)
    name = validate_name(name)
    return f"{parent}/{name}" if parent else name


def object_key(path: str) -> str:
    rel = normalize_path(path)
    return f"{object_storage.KEY_PREFIX}{rel}"


def folder_for(settings, rel_dir: str) -> str:
    backend = object_storage.baidu_client(settings)
    rel = normalize_dir(rel_dir)
    return f"{backend.cfg.root_path}/{rel}" if rel else backend.cfg.root_path


def _file_time(timestamp) -> int | None:
    try:
        value = int(timestamp or 0)
    except (TypeError, ValueError):
        value = 0
    return value * 1000 if value > 0 else None


def _iso_time(timestamp) -> str | None:
    try:
        value = int(timestamp or 0)
    except (TypeError, ValueError):
        value = 0
    if value <= 0:
        return None
    try:
        return datetime.fromtimestamp(value).strftime("%Y-%m-%d %H:%M:%S")
    except (OverflowError, OSError, ValueError):
        return None


def _entry_from_remote(rel_dir: str, item: dict) -> dict | None:
    if not isinstance(item, dict):
        return None
    raw_path = str(item.get("path") or "").replace("\\", "/").strip()
    is_dir = int(item.get("isdir") or 0) == 1
    raw_path = raw_path.rstrip("/")
    name = str(item.get("server_filename") or "").strip()
    if not name:
        name = raw_path.rsplit("/", 1)[-1] if raw_path else ""
    if not name or name in (".", "..") or "/" in name:
        return None
    rel = f"{rel_dir}/{name}" if rel_dir else name
    size = 0 if is_dir else max(0, int(item.get("size") or 0))
    mtime = item.get("server_mtime") or item.get("server_ctime") or item.get("local_mtime")
    try:
        mtime_seconds = int(mtime or 0)
    except (TypeError, ValueError):
        mtime_seconds = 0
    return {
        "path": rel,
        "name": name,
        "isDir": is_dir,
        "size": size,
        "mtime": _file_time(mtime_seconds),
        "mtimeSeconds": mtime_seconds,
        "updateTime": _iso_time(mtime_seconds),
    }


def list_directory(settings, rel_dir: str | None = "") -> list[dict]:
    require_supported(settings)
    rel = normalize_dir(rel_dir)
    backend = object_storage.baidu_client(settings)
    remote = f"{backend.cfg.root_path}/{rel}" if rel else backend.cfg.root_path
    raw = backend.list_dir(remote)
    if raw is None:
        if rel:
            raise BusinessException(f"目录不存在：{rel}")
        raw = []
    result: list[dict] = []
    seen: set[str] = set()
    for item in raw:
        entry = _entry_from_remote(rel, item)
        if entry is None or entry["path"] in seen:
            continue
        # 仅保留当前目录的直接子项
        if entry["name"] in (".", ".."):
            continue
        if rel and not entry["path"].startswith(rel + "/"):
            continue
        seen.add(entry["path"])
        result.append(entry)
    result.sort(key=lambda entry: (not entry["isDir"], entry["name"].casefold()))
    return result


def stat_path(settings, rel_path: str | None) -> dict | None:
    require_supported(settings)
    rel = normalize_dir(rel_path)
    if not rel:
        return {
            "path": "",
            "name": "",
            "isDir": True,
            "size": 0,
            "mtime": None,
            "mtimeSeconds": 0,
            "updateTime": None,
        }
    backend = object_storage.baidu_client(settings)
    key = object_key(rel)
    try:
        meta = backend.stat(key)
    except BusinessException:
        meta = None
    if isinstance(meta, dict) and int(meta.get("errno") or 0) in (0,):
        entry = _entry_from_remote("", dict(meta, path=rel, server_filename=rel.rsplit("/", 1)[-1]))
        if entry is not None:
            entry["path"] = rel
            return entry
    parent, name = split_parent(rel)
    try:
        siblings = list_directory(settings, parent)
    except BusinessException:
        siblings = []
    for entry in siblings:
        if entry["name"].casefold() == name.casefold():
            return entry
    return None


def ensure_directory(settings, rel_dir: str | None) -> str:
    rel = normalize_dir(rel_dir)
    if not rel:
        return ""
    if stat_path(settings, rel) is not None:
        return rel
    create_directory(settings, *split_parent(rel))
    return rel


def create_directory(settings, parent_dir: str | None, name: str) -> dict:
    require_supported(settings)
    parent = normalize_dir(parent_dir)
    folder_name = validate_name(name)
    target = join_path(parent, folder_name)
    existing = stat_path(settings, target)
    if existing is not None:
        raise BusinessException("已存在同名文件或文件夹")
    if parent:
        ensure_directory(settings, parent)
    backend = object_storage.baidu_client(settings)
    backend.create_directory(target)
    return {"path": target, "name": folder_name, "isDir": True, "size": 0, "mtime": None, "updateTime": None}


def rename_path(settings, rel_path: str | None, new_name: str) -> dict:
    require_supported(settings)
    rel = normalize_path(rel_path)
    folder_name = validate_name(new_name)
    parent, old_name = split_parent(rel)
    if old_name == folder_name:
        entry = stat_path(settings, rel)
        if entry is None:
            raise BusinessException("文件不存在")
        return entry
    target = join_path(parent, folder_name)
    if stat_path(settings, target) is not None:
        raise BusinessException("已存在同名文件或文件夹")
    backend = object_storage.baidu_client(settings)
    backend.move(object_key(rel), object_key(target))
    try:
        cached_old = backend.cache_path(rel)
        cached_new = backend.cache_path(target)
        if cached_old.exists():
            cached_new.parent.mkdir(parents=True, exist_ok=True)
            if cached_new.exists():
                if cached_new.is_dir():
                    shutil.rmtree(cached_new, ignore_errors=True)
                else:
                    cached_new.unlink(missing_ok=True)
            shutil.move(str(cached_old), str(cached_new))
    except Exception:
        pass
    entry = stat_path(settings, target)
    if entry is None:
        entry = {"path": target, "name": folder_name, "isDir": False, "size": 0, "mtime": None, "updateTime": None}
    return entry


def delete_paths(settings, paths: list[str] | None) -> dict:
    require_supported(settings)
    if not isinstance(paths, list) or not paths:
        raise BusinessException("请选择要删除的文件或文件夹")
    backend = object_storage.baidu_client(settings)
    deleted = 0
    for raw in paths:
        rel = normalize_path(raw)
        key = object_key(rel)
        try:
            backend.delete(key, adaptive=True)
        except BusinessException:
            raise
        deleted += 1
        try:
            cached = backend.cache_path(rel)
            if cached.exists():
                if cached.is_dir():
                    shutil.rmtree(cached, ignore_errors=True)
                else:
                    cached.unlink(missing_ok=True)
        except Exception:
            pass
    return {"deleted": deleted}


def prepare_upload(
    settings,
    user_id: str | None,
    parent_dir: str | None,
    filename: str | None,
    size: int | None,
    *,
    overwrite: bool = False,
) -> dict:
    require_supported(settings)
    parent = normalize_dir(parent_dir)
    name = validate_name(filename)
    try:
        length = int(size or 0)
    except (TypeError, ValueError) as exc:
        raise BusinessException("文件大小无效") from exc
    if length <= 0:
        raise BusinessException("文件不能为空")
    if length > upload_session.max_upload_bytes():
        raise BusinessException("文件超过 4GB 上限")
    if parent:
        parent_entry = stat_path(settings, parent)
        if parent_entry is None:
            raise BusinessException("目标目录不存在")
        if not parent_entry.get("isDir"):
            raise BusinessException("目标路径不是文件夹")
    target = join_path(parent, name)
    existing = stat_path(settings, target)
    if existing is not None:
        if existing.get("isDir"):
            raise BusinessException("已存在同名文件夹")
        if not overwrite:
            raise BusinessException(f"已存在同名文件「{name}」，不允许重复上传，请修改文件名")
    meta = upload_session.create_session(
        settings,
        user_id,
        "netdisk",
        name,
        length,
        overwrite_key=target if overwrite else None,
        replace_key=target if existing is not None else None,
        object_key=object_key(target),
    )
    return {
        "uploadId": meta["uploadId"],
        "chunkSize": meta["chunkSize"],
        "size": length,
        "totalChunks": upload_session.total_chunks(meta),
        "filename": name,
        "path": target,
    }


def complete_upload(settings, user_id: str | None, upload_id: str) -> dict:
    require_supported(settings)
    meta, assembled = upload_session.assemble_session(settings, str(upload_id or ""), user_id)
    key = str(meta.get("key") or "")
    if not key.startswith(object_storage.KEY_PREFIX):
        upload_session.cleanup_session(settings, str(upload_id or ""))
        raise BusinessException("上传会话数据损坏")
    rel = key[len(object_storage.KEY_PREFIX):]
    object_storage.save_object_file(settings, key, assembled)
    upload_session.cleanup_session(settings, str(upload_id or ""))
    entry = stat_path(settings, rel)
    if entry is None:
        entry = {
            "path": rel,
            "name": rel.rsplit("/", 1)[-1],
            "isDir": False,
            "size": int(meta.get("size") or 0),
            "mtime": None,
            "updateTime": None,
        }
    return entry


def abort_upload(settings, upload_id: str | None) -> None:
    upload_session.cleanup_session(settings, str(upload_id or ""))


def media_type_for(filename: str) -> str:
    return mimetypes.guess_type(filename or "")[0] or "application/octet-stream"


def content_disposition(kind: str, filename: str) -> str:
    return f"{kind}; filename*=UTF-8''{urllib.parse.quote(filename)}"
