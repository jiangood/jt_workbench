from __future__ import annotations

import re

from jt_workbench.errors import BusinessException
from jt_workbench.services.baidu_pan import BaiduBackend

KEY_PREFIX = "baidu:"
NAMESPACE_FOLDERS = {
    "note-image": "笔记图片",
    "note-file": "笔记附件",
    "zsxq-image": "知识星球图片",
    "zsxq-file": "知识星球附件",
    "stock": "鱼池",
    "reminder": "提醒",
}
_KEY_NAMESPACE_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


def backend_type(_settings) -> str:
    return "BAIDU"


def is_baidu_key(object_key: str | None) -> bool:
    key = str(object_key or "").strip("/")
    return bool(key)


def namespace_folder(namespace: str) -> str:
    ns = str(namespace or "").strip().strip("/")
    if not ns or "/" in ns or ns in (".", "..") or not _KEY_NAMESPACE_RE.fullmatch(ns):
        raise BusinessException("非法存储命名空间")
    return NAMESPACE_FOLDERS.get(ns, ns)


def namespace_prefix(namespace: str) -> str:
    return f"{KEY_PREFIX}{namespace_folder(namespace)}/"


def _baidu(settings) -> BaiduBackend:
    client = getattr(settings, "_baidu_client", None)
    if client is None:
        client = BaiduBackend(settings)
        try:
            settings._baidu_client = client
        except Exception:
            pass
    return client


def baidu_client(settings) -> BaiduBackend:
    return _baidu(settings)


def save_object(settings, object_key: str, data: bytes) -> None:
    _baidu(settings).save(object_key, data)


def read_object(settings, object_key: str) -> bytes:
    return _baidu(settings).read_bytes(object_key)


def delete_object(settings, object_key: str) -> None:
    _baidu(settings).delete(object_key)


def object_exists(settings, object_key: str) -> bool:
    return _baidu(settings).exists(object_key)


def remote_meta(settings, object_key: str) -> dict | None:
    return _baidu(settings).stat(object_key)
