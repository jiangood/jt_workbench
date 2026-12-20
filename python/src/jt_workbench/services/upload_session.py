from __future__ import annotations

import json
import math
import os
import re
import secrets
import shutil
import time
from pathlib import Path

from open_admin import BusinessException
from jt_workbench.services import object_storage

CHUNK_SIZE = 4 * 1024 * 1024
MAX_SESSION_BYTES = CHUNK_SIZE * 1024  # 4GB，对应百度网盘 1024 个 4MB 分片上限
SESSION_TTL_SECONDS = 24 * 3600
_UPLOAD_ID_RE = re.compile(r"^[A-Za-z0-9_-]{16,64}$")


def is_supported(settings) -> bool:
    return object_storage.backend_type(settings) == "BAIDU"


def max_upload_bytes() -> int:
    return MAX_SESSION_BYTES


def sessions_root(settings) -> Path:
    return Path(settings.data_dir) / "upload-sessions"


def _validate_upload_id(upload_id: str) -> str:
    value = str(upload_id or "")
    if not _UPLOAD_ID_RE.fullmatch(value):
        raise BusinessException("上传会话标识无效")
    return value


def _session_dir(settings, upload_id: str) -> Path:
    root = sessions_root(settings).resolve()
    path = (root / _validate_upload_id(upload_id)).resolve()
    if path == root or not str(path).startswith(str(root) + os.sep):
        raise BusinessException("上传会话路径无效")
    return path


def cleanup_expired_sessions(settings) -> None:
    root = sessions_root(settings)
    if not root.is_dir():
        return
    now = time.time()
    try:
        for item in root.iterdir():
            if not item.is_dir():
                continue
            try:
                modified = item.stat().st_mtime
            except OSError:
                continue
            if now - modified > SESSION_TTL_SECONDS:
                shutil.rmtree(item, ignore_errors=True)
    except OSError:
        pass


def create_session(
    settings,
    user_id: str | None,
    namespace: str,
    filename: str,
    size: int,
    target_id: str | None = None,
    overwrite_key: str | None = None,
    replace_key: str | None = None,
    object_key: str | None = None,
) -> dict:
    root = sessions_root(settings)
    root.mkdir(parents=True, exist_ok=True)
    cleanup_expired_sessions(settings)
    upload_id = secrets.token_urlsafe(24)
    directory = root / upload_id
    directory.mkdir(parents=True, exist_ok=False)
    meta = {
        "uploadId": upload_id,
        "userId": str(user_id or ""),
        "filename": filename,
        "size": int(size),
        "namespace": namespace,
        "key": object_key or object_storage.reserve_object_key(settings, namespace, filename, overwrite_key=overwrite_key),
        "targetId": str(target_id) if target_id else None,
        "replaceKey": str(replace_key) if replace_key else None,
        "chunkSize": CHUNK_SIZE,
        "createdAt": time.time(),
    }
    (directory / "meta.json").write_text(json.dumps(meta, ensure_ascii=False), encoding="utf-8")
    return meta


def load_session(
    settings,
    upload_id: str,
    user_id: str | None,
    *,
    require_owner: bool = True,
) -> tuple[Path, dict]:
    directory = _session_dir(settings, upload_id)
    try:
        meta = json.loads((directory / "meta.json").read_text(encoding="utf-8"))
    except FileNotFoundError as exc:
        raise BusinessException("上传会话不存在或已过期") from exc
    except (OSError, ValueError) as exc:
        raise BusinessException("上传会话数据损坏") from exc
    if not isinstance(meta, dict) or meta.get("uploadId") != upload_id:
        raise BusinessException("上传会话数据损坏")
    if require_owner and str(meta.get("userId") or "") != str(user_id or ""):
        raise BusinessException("无权访问该上传会话")
    return directory, meta


def total_chunks(meta: dict) -> int:
    size = max(0, int(meta.get("size") or 0))
    chunk_size = max(1, int(meta.get("chunkSize") or CHUNK_SIZE))
    return max(1, math.ceil(size / chunk_size))


def expected_chunk_size(meta: dict, index: int) -> int:
    chunks = total_chunks(meta)
    if index < 0 or index >= chunks:
        raise BusinessException("分片序号超出范围")
    size = int(meta.get("size") or 0)
    chunk_size = int(meta.get("chunkSize") or CHUNK_SIZE)
    start = index * chunk_size
    return min(chunk_size, max(0, size - start))


def write_chunk(
    settings,
    upload_id: str,
    user_id: str | None,
    index: int | str | None,
    data: bytes,
) -> dict:
    directory, meta = load_session(settings, upload_id, user_id)
    try:
        idx = int(index) if index is not None else -1
    except (TypeError, ValueError) as exc:
        raise BusinessException("分片序号无效") from exc
    expected = expected_chunk_size(meta, idx)
    if len(data) != expected:
        raise BusinessException(f"分片 {idx} 大小不正确，期望 {expected} 字节，实际 {len(data)} 字节")
    chunk_path = directory / f"{idx}.part"
    tmp = directory / f"{idx}.part.tmp"
    tmp.write_bytes(data)
    os.replace(tmp, chunk_path)
    try:
        os.utime(directory, None)
    except OSError:
        pass
    return {"received": idx, "totalChunks": total_chunks(meta)}


def assemble_session(settings, upload_id: str, user_id: str | None) -> tuple[dict, Path]:
    directory, meta = load_session(settings, upload_id, user_id)
    chunks = total_chunks(meta)
    assembled = directory / "assembled.tmp"
    total = 0
    with assembled.open("wb") as out:
        for idx in range(chunks):
            chunk_path = directory / f"{idx}.part"
            if not chunk_path.is_file():
                raise BusinessException(f"缺少分片 {idx}，请重新上传")
            expected = expected_chunk_size(meta, idx)
            actual = chunk_path.stat().st_size
            if actual != expected:
                raise BusinessException(f"分片 {idx} 大小不正确，请重新上传")
            with chunk_path.open("rb") as inp:
                shutil.copyfileobj(inp, out, length=1024 * 1024)
            total += actual
    expected_total = int(meta.get("size") or 0)
    if total != expected_total:
        raise BusinessException("分片合并后大小不一致，请重新上传")
    return meta, assembled


def cleanup_session(settings, upload_id: str) -> None:
    try:
        directory = _session_dir(settings, upload_id)
    except BusinessException:
        return
    shutil.rmtree(directory, ignore_errors=True)
