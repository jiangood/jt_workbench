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
NAMESPACE_FOLDERS = {
    "music": "音乐",
    "book": "书籍",
    "note-image": "笔记图片",
    "note-file": "笔记附件",
    "zsxq-image": "知识星球图片",
    "zsxq-file": "知识星球附件",
    "backup": "数据库备份",
}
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


def namespace_prefix(namespace: str) -> str:
    return f"{KEY_PREFIX}{namespace_folder(namespace)}/"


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
    overwrite_key: str | None = None,
) -> str:
    """生成百度对象 key；同名文件已存在时拒绝（同一记录换文件可传 overwrite_key 覆盖自身）。"""
    if backend_type(settings) != "BAIDU":
        return new_object_key(settings, namespace, filename)
    folder = namespace_folder(namespace)
    safe_name = sanitize_object_filename(filename)
    candidate_key = f"{KEY_PREFIX}{folder}/{safe_name}"
    backend = _baidu(settings)
    if backend.stat(candidate_key) is None:
        return candidate_key
    if overwrite_key and candidate_key == overwrite_key:
        return candidate_key
    raise BusinessException(f"已存在同名文件「{safe_name}」，不允许重复上传，请修改文件名")

def _baidu(settings) -> BaiduBackend:
    return BaiduBackend(settings)


def baidu_client(settings):
    return _baidu(settings)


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


class BytesObjectStream:
    """旧存储对象的范围流包装，保持与百度 DownloadStream 一致的读取接口。"""

    def __init__(self, data: bytes, start_offset: int = 0):
        self._data = data
        self.start_offset = max(0, int(start_offset or 0))

    def iter_chunks(self, chunk_size: int = 64 * 1024):
        for index in range(0, len(self._data), chunk_size):
            chunk = self._data[index:index + chunk_size]
            if chunk:
                yield chunk

    def close(self) -> None:
        return None


def open_object_stream(
    settings,
    object_key: str,
    start: int | None = None,
    end: int | None = None,
):
    """打开对象的流式读取句柄；start/end 为闭区间字节范围，不写入百度本地缓存。"""
    if is_baidu_key(object_key):
        byte_range = (int(start), None if end is None else int(end)) if start is not None else None
        return _baidu(settings).open_download_stream(object_key, byte_range)
    data = read_physical(settings, object_key)
    if start is not None:
        offset = max(0, int(start))
        stop = len(data) - 1 if end is None else min(int(end), len(data) - 1)
        sliced = data[offset:stop + 1] if stop >= offset else b""
        return BytesObjectStream(sliced, start_offset=offset)
    return BytesObjectStream(data, start_offset=0)


def cached_object_path(settings, object_key: str) -> Path | None:
    """返回对象已存在的本地缓存路径（不触发下载）。"""
    if is_baidu_key(object_key):
        try:
            path = _baidu(settings).cache_path(object_key)
        except Exception:
            return None
        return path if path.is_file() else None
    return None


def ensure_object_cached(settings, object_key: str) -> Path:
    """返回对象在本地的可读文件路径（百度对象走本地缓存，旧存储复制到临时文件）。"""
    if is_baidu_key(object_key):
        return _baidu(settings).ensure_cached(object_key)
    import tempfile

    data = read_physical(settings, object_key)
    tmp = Path(tempfile.mkdtemp(prefix="jt-object-")) / "object.bin"
    tmp.write_bytes(data)
    return tmp


def delete_object(settings, object_key: str) -> None:
    if is_baidu_key(object_key):
        _baidu(settings).delete(object_key)
    else:
        delete_physical(settings, object_key)


def object_exists(settings, object_key: str) -> bool:
    if is_baidu_key(object_key):
        return _baidu(settings).exists(object_key)
    return exists_physical(settings, object_key)


def baidu_token_info(settings, *, force_refresh: bool = False) -> dict:
    return _baidu(settings).token_info(force_refresh=force_refresh)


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
