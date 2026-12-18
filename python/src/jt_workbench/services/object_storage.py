from __future__ import annotations

import re
import urllib.parse
import uuid
from pathlib import Path

from open_admin import BusinessException
from open_admin.core.files import delete_physical, exists_physical, read_physical, save_physical
from jt_workbench.services.baidu_pan import BaiduBackend

BAIDU_SEGMENT = "baidu"
KEY_PREFIX = "baidu:"
NAMESPACE_FOLDERS = {"music": "音乐", "book": "书籍"}
_KEY_NAMESPACE_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_BAD_FILENAME_RE = re.compile(r'[\\/:*?"<>|\x00-\x1f]')


def backend_type(settings) -> str:
    from jt_workbench.services.storage_config import load_runtime_storage_config

    return load_runtime_storage_config(settings).store_type


def is_baidu_key(object_key: str | None) -> bool:
    key = str(object_key or "").strip("/")
    if not key:
        return False
    if key.startswith(KEY_PREFIX):
        return True
    parts = key.split("/")
    return len(parts) >= 2 and parts[1] == BAIDU_SEGMENT


def namespace_folder(namespace: str) -> str:
    ns = str(namespace or "").strip().strip("/")
    if not ns or "/" in ns or ns in (".", "..") or not _KEY_NAMESPACE_RE.fullmatch(ns):
        raise BusinessException("非法存储命名空间")
    return NAMESPACE_FOLDERS.get(ns, ns)


def sanitize_object_filename(filename: str | None) -> str:
    name = str(filename or "file").strip()
    name = _BAD_FILENAME_RE.sub("_", name).strip().strip(".") or "file"
    if len(name) > 160:
        base, dot, ext = name.rpartition(".")
        if dot and len(ext) <= 16:
            name = base[: 160 - len(ext) - 1].rstrip(" .") + "." + ext
        else:
            name = name[:160].rstrip(" .")
    return name or "file"


def new_object_key(
    settings,
    namespace: str,
    filename: str | None,
    object_id: str | None = None,
) -> str:
    ns = str(namespace or "").strip().strip("/")
    if not ns or "/" in ns or ns in (".", "..") or not _KEY_NAMESPACE_RE.fullmatch(ns):
        raise BusinessException("非法存储命名空间")
    name = str(filename or "file").strip() or "file"
    if backend_type(settings) == "BAIDU":
        folder = namespace_folder(ns)
        return f"{KEY_PREFIX}{folder}/{sanitize_object_filename(name)}"
    quoted = urllib.parse.quote(name)
    oid = str(object_id or uuid.uuid4()).strip().strip("/")
    if not oid or "/" in oid or ".." in oid:
        raise BusinessException("非法对象标识")
    return f"{ns}/{oid}/{quoted}"


def reserve_object_key(
    settings,
    namespace: str,
    filename: str | None,
    *,
    avoid_key: str | None = None,
) -> str:
    """生成不覆盖已有百度文件的对象 key；同名冲突追加 (2)、(3)…，不使用 UUID 目录。"""
    if backend_type(settings) != "BAIDU":
        return new_object_key(settings, namespace, filename)
    folder = namespace_folder(namespace)
    safe_name = sanitize_object_filename(filename)
    backend = _baidu(settings)
    base, dot, ext = safe_name.rpartition(".")
    if not dot:
        base, ext = safe_name, ""
    for seq in range(1, 1000):
        candidate_name = safe_name if seq == 1 else f"{base} ({seq}){'.' + ext if ext else ''}"
        candidate_key = f"{KEY_PREFIX}{folder}/{candidate_name}"
        if avoid_key and candidate_key == avoid_key:
            continue
        if backend.stat(candidate_key) is None:
            return candidate_key
    raise BusinessException("同名文件过多，请修改文件名后重试")


def _baidu(settings) -> BaiduBackend:
    return BaiduBackend(settings)


def save_object(settings, object_key: str, data: bytes) -> None:
    if is_baidu_key(object_key):
        _baidu(settings).save(object_key, data)
    else:
        save_physical(settings, object_key, data)


def save_object_file(settings, object_key: str, file_path: Path) -> None:
    if is_baidu_key(object_key):
        _baidu(settings).save_file(object_key, Path(file_path))
        return
    try:
        data = Path(file_path).read_bytes()
    except OSError as exc:
        raise BusinessException("读取待上传文件失败") from exc
    save_physical(settings, object_key, data)


def read_object(settings, object_key: str) -> bytes:
    if is_baidu_key(object_key):
        return _baidu(settings).read_bytes(object_key)
    return read_physical(settings, object_key)


def delete_object(settings, object_key: str) -> None:
    if is_baidu_key(object_key):
        _baidu(settings).delete(object_key)
    else:
        delete_physical(settings, object_key)


def object_exists(settings, object_key: str) -> bool:
    if is_baidu_key(object_key):
        return _baidu(settings).exists(object_key)
    return exists_physical(settings, object_key)


def baidu_token_info(settings) -> dict:
    return _baidu(settings).token_info()


def direct_upload_info(settings, object_key: str) -> dict:
    return _baidu(settings).direct_upload_info(object_key)


def remote_meta(settings, object_key: str) -> dict | None:
    return _baidu(settings).stat(object_key)


def download_ticket(settings, object_key: str) -> dict:
    return _baidu(settings).download_ticket(object_key)


def baidu_root_path(settings) -> str:
    return _baidu(settings).cfg.root_path


def move_object(settings, old_key: str, new_key: str) -> None:
    _baidu(settings).move(old_key, new_key)


def forget_cached_key(settings, object_key: str) -> None:
    try:
        _baidu(settings).remove_cached(object_key)
    except Exception:
        pass


def remove_empty_remote_dir(settings, remote_dir: str) -> bool:
    return _baidu(settings).remove_dir_if_empty(remote_dir)
