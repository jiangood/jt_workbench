from __future__ import annotations

import hashlib
import json
import threading
from datetime import datetime

from open_admin import BusinessException
from jt_workbench.services import music as music_service
from jt_workbench.services import object_storage

MUSIC_FOLDER = object_storage.NAMESPACE_FOLDERS["music"]
MUSIC_KEY_PREFIX = f"{object_storage.KEY_PREFIX}{MUSIC_FOLDER}/"
META_SUFFIX = ".meta.json"
_META_CACHE_LOCK = threading.RLock()
_META_CACHE: dict[tuple, dict | None] = {}


def require_supported(settings) -> None:
    if object_storage.backend_type(settings) != "BAIDU":
        raise BusinessException("音乐库直接读取百度网盘目录，请先将「系统参数 → 存储设置 → 默认存储后端」设为 BAIDU")


def music_folder(settings) -> str:
    backend = object_storage.baidu_client(settings)
    return f"{backend.cfg.root_path}/{MUSIC_FOLDER}"


def _format_time(timestamp: int | None) -> str | None:
    if not timestamp:
        return None
    try:
        return datetime.fromtimestamp(timestamp).strftime("%Y-%m-%d %H:%M:%S")
    except (OverflowError, OSError, ValueError):
        return None


def _version(prefix: str, key: str, item: dict) -> str:
    raw = f"{key}:{int(item.get('size') or 0)}:{int(item.get('server_mtime') or item.get('server_ctime') or 0)}"
    return f"{prefix}-{hashlib.sha1(raw.encode('utf-8')).hexdigest()[:16]}"


def _id_for(key: str) -> str:
    return "m" + hashlib.sha1(key.encode("utf-8")).hexdigest()[:20]


def public_item(item: dict) -> dict:
    return {
        key: value
        for key, value in item.items()
        if not key.startswith("_") and key not in ("lrcKey", "metaKey")
    }


def _sidecar_key(audio_key: str, suffix: str) -> str:
    key = str(audio_key or "").strip()
    if not key.startswith(MUSIC_KEY_PREFIX):
        raise BusinessException("非法音乐对象路径")
    name = key[len(MUSIC_KEY_PREFIX):]
    if "/" in name:
        name = name.rsplit("/", 1)[-1]
    stem = name.rsplit(".", 1)[0] if "." in name else name
    return f"{MUSIC_KEY_PREFIX}{stem}{suffix}"


def lrc_key_for_audio_key(audio_key: str) -> str:
    return _sidecar_key(audio_key, ".lrc")


def meta_key_for_audio_key(audio_key: str) -> str:
    return _sidecar_key(audio_key, META_SUFFIX)


def sidecar_keys_for_audio_key(audio_key: str) -> list[str]:
    return [lrc_key_for_audio_key(audio_key), meta_key_for_audio_key(audio_key)]


def _load_meta(settings, key: str, list_item: dict) -> dict | None:
    cache_key = (
        str(getattr(settings, "data_dir", "") or ""),
        key,
        int(list_item.get("size") or 0),
        int(list_item.get("server_mtime") or list_item.get("server_ctime") or 0),
    )
    with _META_CACHE_LOCK:
        if cache_key in _META_CACHE:
            return _META_CACHE[cache_key]
    try:
        raw = object_storage.read_object(settings, key)
        data = json.loads(raw.decode("utf-8-sig"))
    except Exception:
        data = None
    if not isinstance(data, dict):
        data = None
    with _META_CACHE_LOCK:
        if len(_META_CACHE) > 5000:
            _META_CACHE.clear()
        _META_CACHE[cache_key] = data
    return data


def _clean_meta_text(value, max_len: int = 256) -> str | None:
    if value is None:
        return None
    text = " ".join(str(value).split())
    return text[:max_len] if text else None


def _clean_meta_duration(value) -> int | None:
    try:
        number = int(round(float(value)))
    except (TypeError, ValueError):
        return None
    return number if number > 0 else None


def clear_meta_cache() -> None:
    with _META_CACHE_LOCK:
        _META_CACHE.clear()


def list_items(settings) -> list[dict]:
    """扫描百度网盘 /apps/<应用>/音乐 目录，直接生成曲库（不依赖数据库）。"""
    require_supported(settings)
    backend = object_storage.baidu_client(settings)
    folder = music_folder(settings)
    raw_items = backend.list_dir(folder) or []
    files: dict[str, dict] = {}
    for item in raw_items:
        if not isinstance(item, dict) or int(item.get("isdir") or 0) != 0:
            continue
        path = str(item.get("path") or "")
        if not path.startswith(folder + "/"):
            continue
        name = path[len(folder) + 1:]
        if not name or "/" in name or name.startswith("."):
            continue
        files[name] = item

    lrc_by_stem: dict[str, tuple[str, dict]] = {}
    meta_by_stem: dict[str, tuple[str, dict]] = {}
    for name, item in files.items():
        lower = name.lower()
        if lower.endswith(".lrc"):
            lrc_by_stem[name[:-4].casefold()] = (name, item)
        elif lower.endswith(META_SUFFIX):
            meta_by_stem[name[: -len(META_SUFFIX)].casefold()] = (name, item)

    items: list[dict] = []
    for name, item in files.items():
        ext = music_service.extension_of(name)
        if ext not in music_service.AUDIO_EXTS:
            continue
        key = f"{MUSIC_KEY_PREFIX}{name}"
        title, artist = music_service.title_artist_from_filename(name)
        stem = name[: -(len(ext) + 1)] if len(name) > len(ext) else name
        lrc_info = lrc_by_stem.get(stem.casefold())
        lrc_name = lrc_info[0] if lrc_info else None
        lrc_item = lrc_info[1] if lrc_info else None
        lrc_key = f"{MUSIC_KEY_PREFIX}{lrc_name}" if lrc_name else None
        meta_info = meta_by_stem.get(stem.casefold())
        meta_name = meta_info[0] if meta_info else None
        meta_item = meta_info[1] if meta_info else None
        meta_key = f"{MUSIC_KEY_PREFIX}{meta_name}" if meta_name else None
        album = None
        duration = None
        if meta_key and meta_item is not None:
            meta = _load_meta(settings, meta_key, meta_item)
            if meta:
                title = _clean_meta_text(meta.get("title")) or title
                artist = _clean_meta_text(meta.get("artist")) or artist
                album = _clean_meta_text(meta.get("album"))
                duration = _clean_meta_duration(meta.get("duration"))
        mtime = int(item.get("server_mtime") or item.get("server_ctime") or 0)
        items.append(
            {
                "id": _id_for(key),
                "title": title,
                "artist": artist,
                "album": album,
                "duration": duration,
                "format": ext,
                "r2Key": key,
                "version": _version("m", key, item),
                "filename": name,
                "size": int(item.get("size") or 0),
                "updateTime": _format_time(mtime),
                "_mtime": mtime,
                "hasLrc": lrc_item is not None,
                "lrcFilename": lrc_name,
                "lrcSize": int(lrc_item.get("size") or 0) if lrc_item else None,
                "lrcVersion": _version("lrc", lrc_key, lrc_item) if lrc_key and lrc_item else None,
                "lrcKey": lrc_key,
                "metaFilename": meta_name,
                "metaVersion": _version("meta", meta_key, meta_item) if meta_key and meta_item else None,
                "metaKey": meta_key,
            }
        )
    items.sort(key=lambda entry: (entry["_mtime"], entry["filename"]), reverse=True)
    return items


def resolve_item(settings, music_id: str | None) -> dict | None:
    target = str(music_id or "").strip()
    if not target:
        return None
    for item in list_items(settings):
        if item["id"] == target:
            return item
    return None


def item_for_key(settings, object_key: str) -> dict:
    for item in list_items(settings):
        if item["r2Key"] == object_key:
            return item
    raise BusinessException("音乐文件不存在:" + object_key)


def stem_of(name: str | None) -> str:
    import os
    import re

    base = os.path.basename(str(name or "").replace("\\", "/")).strip()
    if "." in base:
        base = base.rsplit(".", 1)[0]
    return re.sub(r"\s+", " ", base).casefold()
