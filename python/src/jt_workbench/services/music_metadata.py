from __future__ import annotations

import json
import re
import shutil
import uuid
from datetime import datetime
from pathlib import Path

from open_admin import BusinessException
from jt_workbench.services import music_library, music_online, object_storage

try:  # pragma: no cover - 依赖缺失时由运行时给出明确提示
    import mutagen  # noqa: F401
    from mutagen.apev2 import APEv2
    from mutagen.asf import ASF
    from mutagen.flac import FLAC
    from mutagen.id3 import ID3, TALB, TIT2, TPE1, USLT, ID3NoHeaderError
    from mutagen.mp4 import MP4
    from mutagen.oggopus import OggOpus
    from mutagen.oggvorbis import OggVorbis
    from mutagen.wave import WAVE
    from mutagen.aiff import AIFF
except Exception:  # pragma: no cover
    mutagen = None

_WRITABLE_EXTS = {"mp3", "flac", "ogg", "opus", "m4a", "wav", "aif", "aiff", "wma", "ape"}


def _clean(value, max_len: int = 512) -> str | None:
    if value is None:
        return None
    text = re.sub(r"\s+", " ", str(value)).strip()
    return text[:max_len] if text else None


def _require_mutagen() -> None:
    if mutagen is None:
        raise BusinessException("服务端缺少 mutagen 组件，无法编辑音频元数据")


def write_audio_tags(
    path: Path,
    ext: str,
    *,
    title: str | None = None,
    artist: str | None = None,
    album: str | None = None,
    lyrics: str | None = None,
) -> None:
    """使用 mutagen 将曲目信息与歌词写入音频文件标签（尽量保留其他已有标签）。"""
    _require_mutagen()
    ext = (ext or "").lower()
    if ext not in _WRITABLE_EXTS:
        raise BusinessException("当前音频格式暂不支持写入元数据标签")
    try:
        if ext == "mp3":
            try:
                tags = ID3(str(path))
            except ID3NoHeaderError:
                tags = ID3()
            if title:
                tags.setall("TIT2", [TIT2(encoding=3, text=[title])])
            if artist:
                tags.setall("TPE1", [TPE1(encoding=3, text=[artist])])
            if album:
                tags.setall("TALB", [TALB(encoding=3, text=[album])])
            if lyrics:
                tags.setall("USLT", [USLT(encoding=3, lang="und", desc="", text=lyrics)])
            tags.save(str(path), v2_version=3)
            return
        if ext == "flac":
            audio = FLAC(str(path))
            _write_vorbis_comment(audio, title, artist, album, lyrics)
            audio.save()
            return
        if ext in {"ogg"}:
            audio = OggVorbis(str(path))
            _write_vorbis_comment(audio, title, artist, album, lyrics)
            audio.save()
            return
        if ext == "opus":
            audio = OggOpus(str(path))
            _write_vorbis_comment(audio, title, artist, album, lyrics)
            audio.save()
            return
        if ext in {"wav", "aif", "aiff"}:
            audio = WAVE(str(path)) if ext == "wav" else AIFF(str(path))
            if audio.tags is None:
                audio.add_tags()
            tags = audio.tags
            if title:
                tags.setall("TIT2", [TIT2(encoding=3, text=[title])])
            if artist:
                tags.setall("TPE1", [TPE1(encoding=3, text=[artist])])
            if album:
                tags.setall("TALB", [TALB(encoding=3, text=[album])])
            if lyrics:
                tags.setall("USLT", [USLT(encoding=3, lang="und", desc="", text=lyrics)])
            audio.save()
            return
        if ext == "m4a":
            audio = MP4(str(path))
            if audio.tags is None:
                audio.add_tags()
            if title:
                audio.tags["\xa9nam"] = [title]
            if artist:
                audio.tags["\xa9ART"] = [artist]
            if album:
                audio.tags["\xa9alb"] = [album]
            if lyrics:
                audio.tags["\xa9lyr"] = [lyrics]
            audio.save()
            return
        if ext == "wma":
            audio = ASF(str(path))
            if title:
                audio["Title"] = [title]
            if artist:
                audio["Author"] = [artist]
            if album:
                audio["WM/AlbumTitle"] = [album]
            if lyrics:
                audio["WM/Lyrics"] = [lyrics]
            audio.save()
            return
        if ext == "ape":
            audio = APEv2(str(path))
            _write_apev2(audio, title, artist, album, lyrics)
            audio.save()
            return
    except BusinessException:
        raise
    except Exception as exc:
        raise BusinessException(f"写入音频元数据失败：{exc}") from exc


def _write_vorbis_comment(audio, title: str | None, artist: str | None, album: str | None, lyrics: str | None) -> None:
    if title:
        audio["title"] = [title]
    if artist:
        audio["artist"] = [artist]
    if album:
        audio["album"] = [album]
    if lyrics:
        audio["lyrics"] = [lyrics]


def _write_apev2(audio, title: str | None, artist: str | None, album: str | None, lyrics: str | None) -> None:
    if title:
        audio["Title"] = title
    if artist:
        audio["Artist"] = artist
    if album:
        audio["Album"] = album
    if lyrics:
        audio["Lyrics"] = lyrics


def read_audio_tags(path: Path) -> dict:
    """读取音频文件标签（用于测试或诊断）。"""
    _require_mutagen()
    try:
        audio = mutagen.File(str(path))
    except Exception as exc:
        raise BusinessException(f"读取音频元数据失败：{exc}") from exc
    if audio is None or audio.tags is None:
        return {}
    tags = audio.tags
    result: dict = {}
    if isinstance(tags, ID3):
        result["title"] = _first_text(tags.getall("TIT2"))
        result["artist"] = _first_text(tags.getall("TPE1"))
        result["album"] = _first_text(tags.getall("TALB"))
        uslt = tags.getall("USLT")
        result["lyrics"] = uslt[0].text if uslt else None
        return result

    def pick(keys: tuple[str, ...]):
        for key in keys:
            try:
                if key in tags:
                    value = tags[key]
                    if isinstance(value, (list, tuple)):
                        return value[0] if value else None
                    return value
            except Exception:
                continue
        return None

    mapping = (
        (("title", "Title", "\xa9nam"), "title"),
        (("artist", "Artist", "Author", "\xa9ART"), "artist"),
        (("album", "Album", "WM/AlbumTitle", "\xa9alb"), "album"),
        (("lyrics", "Lyrics", "WM/Lyrics", "\xa9lyr"), "lyrics"),
    )
    for keys, name in mapping:
        value = pick(keys)
        if value is not None:
            result[name] = str(value)
    return result


def _first_text(frames) -> str | None:
    if not frames:
        return None
    frame = frames[0]
    text = getattr(frame, "text", None)
    if isinstance(text, list):
        return str(text[0]) if text else None
    return str(text) if text else None


def search_track_for_item(item: dict, *, require_lyrics: bool) -> dict | None:
    return music_online.find_track(
        item.get("title") or "",
        item.get("artist"),
        item.get("duration"),
        require_lyrics=require_lyrics,
    )


def auto_download_lyric(settings, item: dict, *, overwrite: bool = False) -> dict:
    if item.get("hasLrc") and not overwrite:
        return {"skipped": True, "message": "已有歌词"}
    track = search_track_for_item(item, require_lyrics=True)
    if not track or not track.get("lyrics"):
        raise BusinessException("未找到匹配的歌词")
    lrc_text = str(track["lyrics"]).strip()
    if not lrc_text:
        raise BusinessException("未找到匹配的歌词")
    target_key = music_library.lrc_key_for_audio_key(item["r2Key"])
    try:
        object_storage.save_object(settings, target_key, lrc_text.encode("utf-8"))
    except Exception as exc:
        raise BusinessException(f"歌词保存失败：{exc}") from exc
    return {
        "skipped": False,
        "source": track.get("source"),
        "synced": bool(track.get("synced")),
        "matchedTitle": track.get("title"),
        "matchedArtist": track.get("artist"),
        "lyrics": lrc_text,
    }


def auto_edit_metadata(settings, item: dict, *, overwrite: bool = True, write_lyrics: bool = True) -> dict:
    audio_key = item.get("r2Key") or ""
    if not audio_key:
        raise BusinessException("这首音乐还没有音频文件")
    if item.get("metaVersion") and not overwrite:
        return {"skipped": True, "message": "已有元数据"}
    track = search_track_for_item(item, require_lyrics=False)
    if track is None and write_lyrics:
        track = search_track_for_item(item, require_lyrics=True)
    if track is None:
        raise BusinessException("未找到匹配的在线曲目信息")
    title = _clean(track.get("title")) or _clean(item.get("title"))
    artist = _clean(track.get("artist")) or _clean(item.get("artist"))
    album = _clean(track.get("album"))
    duration = track.get("duration") if isinstance(track.get("duration"), int) and track.get("duration") > 0 else None
    lyrics = str(track.get("lyrics") or "").strip() or None
    if not title:
        raise BusinessException("在线元数据缺少歌名")

    ext = music_library.music_service.safe_extension(item.get("filename") or audio_key)
    source_path = object_storage.ensure_object_cached(settings, audio_key)
    work_dir = Path(settings.data_dir) / "music-edit-tmp"
    work_dir.mkdir(parents=True, exist_ok=True)
    tmp_path = work_dir / f"{uuid.uuid4().hex}.{ext}"
    try:
        shutil.copyfile(source_path, tmp_path)
        write_audio_tags(tmp_path, ext, title=title, artist=artist, album=album, lyrics=lyrics)
        if tmp_path.stat().st_size <= 0:
            raise BusinessException("修改后的音频文件为空")
        object_storage.save_object_file(settings, audio_key, tmp_path)
    finally:
        try:
            if tmp_path.exists():
                tmp_path.unlink()
        except OSError:
            pass

    meta_payload = {
        "title": title,
        "artist": artist,
        "album": album,
        "duration": duration,
        "source": track.get("source"),
        "updatedAt": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
    }
    meta_payload = {key: value for key, value in meta_payload.items() if value not in (None, "")}
    meta_key = music_library.meta_key_for_audio_key(audio_key)
    try:
        object_storage.save_object(
            settings,
            meta_key,
            json.dumps(meta_payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8"),
        )
    except Exception as exc:
        raise BusinessException(f"元数据保存失败：{exc}") from exc
    music_library.clear_meta_cache()

    lyrics_saved = False
    if write_lyrics and lyrics and (overwrite or not item.get("hasLrc")):
        target_key = music_library.lrc_key_for_audio_key(audio_key)
        try:
            object_storage.save_object(settings, target_key, lyrics.encode("utf-8"))
            lyrics_saved = True
        except Exception:
            lyrics_saved = False

    return {
        "skipped": False,
        "source": track.get("source"),
        "synced": bool(track.get("synced")),
        "title": title,
        "artist": artist,
        "album": album,
        "duration": duration,
        "hasLyrics": bool(lyrics),
        "lyricsSaved": lyrics_saved,
    }
