from __future__ import annotations

import hashlib
import re
import urllib.parse

from open_admin import BusinessException
from jt_workbench.services import object_storage
from jt_workbench.util import audit_fields

AUDIO_EXTS = {
    "mp3",
    "flac",
    "wav",
    "m4a",
    "aac",
    "ogg",
    "opus",
    "wma",
    "ape",
    "aif",
    "aiff",
}

MIME_TYPES = {
    "mp3": "audio/mpeg",
    "flac": "audio/flac",
    "wav": "audio/wav",
    "m4a": "audio/mp4",
    "aac": "audio/aac",
    "ogg": "audio/ogg",
    "opus": "audio/ogg",
    "wma": "audio/x-ms-wma",
    "ape": "audio/x-ape",
    "aif": "audio/aiff",
    "aiff": "audio/aiff",
}


def _clean_text(value, max_len: int = 512) -> str | None:
    if value is None:
        return None
    text = re.sub(r"\s+", " ", str(value)).strip()
    return text[:max_len] if text else None


def normalize_duration(value) -> int | None:
    if value is None or str(value).strip() == "":
        return None
    try:
        number = int(float(str(value)))
    except (TypeError, ValueError) as exc:
        raise BusinessException("时长格式无效") from exc
    if number < 0:
        raise BusinessException("时长不能为负数")
    return number


def extension_of(value: str | None) -> str:
    text = str(value or "").strip()
    if "." in text:
        text = text.rsplit(".", 1)[1]
    return text.strip().lower()


def safe_extension(filename: str | None, fallback: str | None = None) -> str:
    ext = extension_of(filename)
    if ext not in AUDIO_EXTS:
        ext = extension_of(fallback)
    if ext not in AUDIO_EXTS:
        raise BusinessException("仅支持音频文件：" + "、".join(sorted(AUDIO_EXTS)))
    return ext


def title_artist_from_filename(filename: str | None) -> tuple[str, str | None]:
    base = re.sub(r"\.[^.]+$", "", str(filename or "").strip()).strip()
    if not base:
        return "未命名音乐", None
    if " - " in base:
        artist, title = base.split(" - ", 1)
        artist = artist.strip()
        title = title.strip()
        if title:
            return title, artist or None
    return base, None


def decode_lrc(data: bytes) -> str:
    if not data:
        raise BusinessException("歌词文件为空")
    if len(data) > 2 * 1024 * 1024:
        raise BusinessException("歌词文件过大")
    text = None
    for encoding in ("utf-8-sig", "utf-8", "gb18030", "big5"):
        try:
            text = data.decode(encoding)
            break
        except UnicodeDecodeError:
            continue
    if text is None:
        raise BusinessException("歌词文件编码不支持，请使用 UTF-8")
    text = text.replace("\r\n", "\n").replace("\r", "\n").replace("\ufeff", "").strip()
    if not text:
        raise BusinessException("歌词文件为空")
    if "\x00" in text:
        raise BusinessException("歌词文件包含非法字符")
    if len(text) > 500000:
        raise BusinessException("歌词内容过长")
    return text


def lyric_version_of(lyric) -> str | None:
    if lyric is None or not getattr(lyric, "lrc_key", None):
        return None
    digest = hashlib.sha1(
        f"{lyric.lrc_key}:{lyric.size or 0}:{lyric.update_time or ''}".encode("utf-8")
    ).hexdigest()[:16]
    return f"lrc-{digest}"


def serialize_music(row, lyric=None) -> dict:
    data = audit_fields(row)
    data.update(
        {
            "title": row.title,
            "artist": row.artist,
            "album": row.album,
            "duration": row.duration,
            "format": row.format,
            "r2Key": row.r2_key,
            "version": version_of(row),
            "filename": row.filename,
            "size": row.size,
            "hasLrc": bool(lyric is not None and getattr(lyric, "lrc_key", None)),
            "lrcFilename": getattr(lyric, "filename", None) if lyric is not None else None,
            "lrcSize": getattr(lyric, "size", None) if lyric is not None else None,
            "lrcVersion": lyric_version_of(lyric),
        }
    )
    return data


def version_of(music) -> str:
    key = (music.r2_key or "").strip()
    if key.startswith("baidu:"):
        digest = hashlib.sha1(f"{key}:{music.size or 0}:{music.update_time or ''}".encode("utf-8")).hexdigest()[:16]
        return f"baidu-{digest}"
    if key:
        return key
    return f"music-{music.id or ''}-{music.size or 0}"


def media_type(music) -> str:
    ext = extension_of(music.filename) or extension_of(music.format) or extension_of(music.r2_key)
    return MIME_TYPES.get(ext, "application/octet-stream")


def download_filename(music) -> str:
    def clean(name: str | None) -> str:
        if not name:
            return ""
        text = str(name).replace("\\", "_").replace("/", "_")
        text = re.sub(r"[\x00-\x1f\"<>|:*?]", "_", text)
        return text.strip()

    name = clean(music.filename)
    ext = extension_of(name) or extension_of(music.format) or extension_of(music.r2_key) or "mp3"
    if name:
        return name if extension_of(name) else f"{name}.{ext}"
    title = clean(music.title) or clean(music.id) or "music"
    return f"{title}.{ext}"


def content_disposition(kind: str, filename: str) -> str:
    return f"{kind}; filename*=UTF-8''{urllib.parse.quote(filename)}"


def download_bytes(settings, music) -> bytes:
    if not music.r2_key:
        raise BusinessException("这首音乐还没有上传音频文件")
    return object_storage.read_object(settings, music.r2_key)
