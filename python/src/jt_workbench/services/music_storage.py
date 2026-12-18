from __future__ import annotations

import urllib.parse
import uuid
from pathlib import Path

from open_admin import BusinessException
from open_admin.core.files import delete_physical, exists_physical, read_physical, save_physical
from jt_workbench.services.baidu_pan import BaiduBackend

BAIDU_MUSIC_PREFIX = "music/baidu/"


def storage_kind(settings) -> str:
    from jt_workbench.services.storage_config import load_runtime_storage_config

    return load_runtime_storage_config(settings).music_store_type


def is_baidu_key(object_key: str | None) -> bool:
    return str(object_key or "").startswith(BAIDU_MUSIC_PREFIX)


def new_music_key(settings, filename: str | None) -> str:
    name = str(filename or "music.mp3").strip() or "music.mp3"
    quoted = urllib.parse.quote(name)
    if storage_kind(settings) == "BAIDU":
        return f"{BAIDU_MUSIC_PREFIX}{uuid.uuid4()}/{quoted}"
    return f"music/{uuid.uuid4()}/{quoted}"


def _baidu(settings) -> BaiduBackend:
    return BaiduBackend(settings)


def save_music(settings, object_key: str, data: bytes) -> None:
    if is_baidu_key(object_key):
        _baidu(settings).save(object_key, data)
    else:
        save_physical(settings, object_key, data)


def save_music_file(settings, object_key: str, file_path: Path) -> None:
    if is_baidu_key(object_key):
        _baidu(settings).save_file(object_key, Path(file_path))
        return
    try:
        data = Path(file_path).read_bytes()
    except OSError as exc:
        raise BusinessException("读取待上传文件失败") from exc
    save_physical(settings, object_key, data)


def read_music(settings, object_key: str) -> bytes:
    if is_baidu_key(object_key):
        return _baidu(settings).read_bytes(object_key)
    return read_physical(settings, object_key)


def delete_music(settings, object_key: str) -> None:
    if is_baidu_key(object_key):
        _baidu(settings).delete(object_key)
    else:
        delete_physical(settings, object_key)


def music_exists(settings, object_key: str) -> bool:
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
