from __future__ import annotations

import hashlib
import threading
from datetime import datetime

from open_admin import BusinessException
from jt_workbench.services import music as music_service
from jt_workbench.services import music_metadata, object_storage

MUSIC_FOLDER = object_storage.NAMESPACE_FOLDERS["music"]
MUSIC_KEY_PREFIX = f"{object_storage.KEY_PREFIX}{MUSIC_FOLDER}/"
_TAG_CACHE_LOCK = threading.RLock()
_TAG_CACHE: dict[tuple, dict | None] = {}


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
        if not key.startswith("_") and key not in ("lrcKey",)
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


def sidecar_keys_for_audio_key(audio_key: str) -> list[str]:
    return [lrc_key_for_audio_key(audio_key)]


def _load_tags(settings, key: str, list_item: dict) -> dict | None:
    cache_key = (
        str(getattr(settings, "data_dir", "") or ""),
        key,
        int(list_item.get("size") or 0),
        int(list_item.get("server_mtime") or list_item.get("server_ctime") or 0),
    )
    with _TAG_CACHE_LOCK:
        if cache_key in _TAG_CACHE:
            return _TAG_CACHE[cache_key]
    path = object_storage.cached_object_path(settings, key)
    if path is None:
        return None
    data: dict | None = None
    try:
        raw = music_metadata.read_audio_tags(path)
        data = raw if isinstance(raw, dict) else None
    except Exception:
        data = None
    with _TAG_CACHE_LOCK:
        if len(_TAG_CACHE) > 5000:
            _TAG_CACHE.clear()
        _TAG_CACHE[cache_key] = data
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


def clear_tag_cache() -> None:
    with _TAG_CACHE_LOCK:
        _TAG_CACHE.clear()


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
    for name, item in files.items():
        if name.lower().endswith(".lrc"):
            lrc_by_stem[name[:-4].casefold()] = (name, item)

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
        album = None
        duration = None
        has_tags = False
        tags = _load_tags(settings, key, item)
        if tags:
            title = _clean_meta_text(tags.get("title")) or title
            artist = _clean_meta_text(tags.get("artist")) or artist
            album = _clean_meta_text(tags.get("album"))
            duration = _clean_meta_duration(tags.get("duration"))
            has_tags = bool(
                _clean_meta_text(tags.get("title"))
                or _clean_meta_text(tags.get("artist"))
                or _clean_meta_text(tags.get("album"))
            )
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
                "hasTags": has_tags,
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
