from __future__ import annotations

import re
import unicodedata
from typing import Any

import httpx
from open_admin import BusinessException
from jt_workbench.services import music as music_service

LRCLIB_API = "https://lrclib.net/api"
NETEASE_API = "https://music.163.com/api"
USER_AGENT = "jt-workbench/2.3.20 (https://github.com/jiangood/jt_workbench)"
_SEARCH_TIMEOUT = 10.0

# 测试可通过设置该 transport 拦截所有在线歌词/元数据请求
_HTTP_TRANSPORT: httpx.BaseTransport | None = None


def _client(timeout: float = _SEARCH_TIMEOUT) -> httpx.Client:
    return httpx.Client(
        timeout=timeout,
        transport=_HTTP_TRANSPORT,
        follow_redirects=True,
        headers={
            "User-Agent": USER_AGENT,
            "Accept": "application/json",
        },
    )


def _get_json(url: str, params: dict[str, Any] | None = None, *, headers: dict[str, str] | None = None) -> Any:
    try:
        with _client() as client:
            resp = client.get(url, params=params, headers=headers)
    except httpx.HTTPError as exc:
        raise BusinessException("在线搜索失败：网络错误") from exc
    if resp.status_code >= 400:
        raise BusinessException(f"在线搜索失败（HTTP {resp.status_code}）")
    try:
        return resp.json()
    except Exception as exc:
        raise BusinessException("在线搜索返回数据异常") from exc


def _normalize(value: Any) -> str:
    text = unicodedata.normalize("NFKC", str(value or "")).casefold()
    return "".join(ch for ch in text if ch.isalnum())


def _base_title(value: Any) -> str:
    text = str(value or "").strip()
    # 去掉 (Live) / [伴奏] / （Remix）等括号后缀，用于匹配主歌名
    text = re.sub(r"[\(\[（【].*?[\)\]）】]", " ", text)
    text = re.split(r"\s+-\s+", text, maxsplit=1)[0]
    return text.strip()


def _title_forms(value: Any) -> set[str]:
    forms: set[str] = set()
    for raw in (value, _base_title(value)):
        normalized = _normalize(raw)
        if normalized:
            forms.add(normalized)
    text = str(value or "")
    stripped = re.sub(r"(?i)\b(feat\.?|ft\.?)\s+.+$", "", text).strip()
    if stripped:
        normalized = _normalize(stripped)
        if normalized:
            forms.add(normalized)
    return forms


def _artist_forms(value: Any) -> set[str]:
    text = str(value or "").strip()
    if not text:
        return set()
    pieces = re.split(r"\s*(?:/|,|，|、|&|;|；|\bfeat\.?\b|\bft\.?\b)\s*", text, flags=re.IGNORECASE)
    forms: set[str] = set()
    for piece in [text, *pieces]:
        normalized = _normalize(piece)
        if normalized:
            forms.add(normalized)
    return forms


def _duration_seconds(value: Any) -> int | None:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    if number <= 0:
        return None
    return int(round(number))


def _score_candidate(
    query_title: str,
    query_artist: str | None,
    query_duration: int | None,
    cand_title: Any,
    cand_artist: Any,
    cand_duration: int | None,
    *,
    has_lyrics: bool,
    synced: bool,
) -> float:
    query_title_forms = _title_forms(query_title)
    cand_title_forms = _title_forms(cand_title)
    if not query_title_forms or not cand_title_forms:
        return -1.0
    title_score = 0.0
    if query_title_forms & cand_title_forms:
        title_score = 100.0
    else:
        for q in query_title_forms:
            for c in cand_title_forms:
                if len(q) >= 2 and len(c) >= 2 and (q in c or c in q):
                    title_score = max(title_score, 65.0)
    if title_score <= 0:
        return -1.0
    score = title_score
    if query_artist:
        query_artists = _artist_forms(query_artist)
        cand_artists = _artist_forms(cand_artist)
        if query_artists & cand_artists:
            score += 50.0
        elif any(
            len(a) >= 2 and len(b) >= 2 and (a in b or b in a)
            for a in query_artists
            for b in cand_artists
        ):
            score += 25.0
        else:
            score -= 35.0
    if query_duration and cand_duration:
        diff = abs(query_duration - cand_duration)
        if diff <= 2:
            score += 18.0
        elif diff <= 5:
            score += 12.0
        elif diff <= 10:
            score += 6.0
        elif diff > 30:
            score -= 10.0
    if has_lyrics:
        score += 4.0
        if synced:
            score += 2.0
    return score


def _plain_to_lrc(plain: str, duration: int | None) -> str:
    lines = [line.strip() for line in str(plain or "").splitlines() if line.strip()]
    if not lines:
        return ""
    total = float(duration or 0)
    if total <= 0:
        total = max(len(lines) * 4.0, 4.0)
    # 纯文本歌词没有时间轴：按行数估算，限制在 1.5~8 秒/行，避免长歌后半段偏移过大
    step = max(1.5, min(8.0, (total - 1.0) / max(len(lines), 1)))
    output: list[str] = []
    for index, line in enumerate(lines):
        seconds = 1.0 + index * step
        minutes = int(seconds // 60)
        remain = seconds - minutes * 60
        output.append(f"[{minutes:02d}:{remain:05.2f}]{line}")
    return "\n".join(output)


def _clean_lyrics(raw: Any, duration: int | None) -> tuple[str | None, bool]:
    text = str(raw or "").strip()
    if not text:
        return None, False
    try:
        normalized = music_service.decode_lrc(text.encode("utf-8"))
    except BusinessException:
        return None, False
    if re.search(r"\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\]", normalized):
        return normalized, True
    converted = _plain_to_lrc(normalized, duration)
    return (converted or None), False


def _search_lrclib(title: str, artist: str | None, duration: int | None, *, require_lyrics: bool) -> dict | None:
    params: dict[str, Any] = {"track_name": title}
    if artist:
        params["artist_name"] = artist
    payload = _get_json(f"{LRCLIB_API}/search", params)
    candidates = payload if isinstance(payload, list) else []
    if not candidates and artist:
        payload = _get_json(f"{LRCLIB_API}/search", {"q": f"{artist} {title}".strip()})
        candidates = payload if isinstance(payload, list) else []
    best: tuple[float, dict] | None = None
    for cand in candidates:
        if not isinstance(cand, dict):
            continue
        cand_title = cand.get("trackName") or cand.get("name")
        cand_artist = cand.get("artistName")
        cand_duration = _duration_seconds(cand.get("duration"))
        synced_raw = str(cand.get("syncedLyrics") or "").strip()
        plain_raw = str(cand.get("plainLyrics") or "").strip()
        instrumental = bool(cand.get("instrumental"))
        if instrumental:
            if require_lyrics:
                continue
            lyrics, synced = None, False
        else:
            lyrics, synced = _clean_lyrics(synced_raw or plain_raw, cand_duration)
        if require_lyrics and not lyrics:
            continue
        score = _score_candidate(
            title,
            artist,
            duration,
            cand_title,
            cand_artist,
            cand_duration,
            has_lyrics=bool(lyrics),
            synced=synced,
        )
        if score < 55:
            continue
        album = str(cand.get("albumName") or "").strip() or None
        entry = {
            "title": str(cand_title or title).strip() or title,
            "artist": str(cand_artist or artist or "").strip() or None,
            "album": album,
            "duration": cand_duration,
            "lyrics": lyrics,
            "synced": synced,
            "source": "lrclib",
        }
        if best is None or score > best[0]:
            best = (score, entry)
    return best[1] if best else None


def _netease_lyric(song_id: Any) -> str | None:
    payload = _get_json(
        f"{NETEASE_API}/song/lyric",
        {"id": str(song_id), "lv": "1", "kv": "1", "tv": "-1"},
        headers={"Referer": "https://music.163.com/"},
    )
    if not isinstance(payload, dict):
        return None
    for key in ("lrc", "klyric"):
        section = payload.get(key)
        if isinstance(section, dict):
            lyric = str(section.get("lyric") or "").strip()
            if lyric:
                return lyric
    return None


def _search_netease(title: str, artist: str | None, duration: int | None, *, require_lyrics: bool) -> dict | None:
    query = f"{title} {artist}".strip() if artist else title
    payload = _get_json(
        f"{NETEASE_API}/search/get/web",
        {"s": query, "type": "1", "limit": "10", "offset": "0"},
        headers={"Referer": "https://music.163.com/"},
    )
    result = payload.get("result") if isinstance(payload, dict) else None
    songs = result.get("songs") if isinstance(result, dict) else None
    if not isinstance(songs, list) or not songs:
        return None
    ranked: list[tuple[float, dict]] = []
    for song in songs:
        if not isinstance(song, dict):
            continue
        artists_raw = song.get("artists") or song.get("ar") or []
        if isinstance(artists_raw, list):
            cand_artist = " / ".join(
                str(item.get("name") or "").strip()
                for item in artists_raw
                if isinstance(item, dict) and str(item.get("name") or "").strip()
            ) or None
        else:
            cand_artist = None
        album_raw = song.get("album") or song.get("al") or {}
        album = str(album_raw.get("name") or "").strip() or None if isinstance(album_raw, dict) else None
        cand_duration = _duration_seconds(song.get("duration") or song.get("dt"))
        score = _score_candidate(
            title,
            artist,
            duration,
            song.get("name"),
            cand_artist,
            cand_duration,
            has_lyrics=True,
            synced=True,
        )
        if score < 55:
            continue
        ranked.append((score, {
            "id": song.get("id"),
            "title": str(song.get("name") or title).strip() or title,
            "artist": cand_artist,
            "album": album,
            "duration": cand_duration,
            "score": score,
        }))
    ranked.sort(key=lambda entry: entry[0], reverse=True)
    for _score, entry in ranked[:3]:
        raw = _netease_lyric(entry.get("id"))
        if not raw:
            continue
        lyrics, synced = _clean_lyrics(raw, entry.get("duration"))
        if require_lyrics and not lyrics:
            continue
        return {
            "title": entry["title"],
            "artist": entry["artist"],
            "album": entry["album"],
            "duration": entry["duration"],
            "lyrics": lyrics,
            "synced": synced,
            "source": "netease",
        }
    return None


def find_track(
    title: str,
    artist: str | None = None,
    duration: int | None = None,
    *,
    require_lyrics: bool = False,
) -> dict | None:
    """在线搜索曲目信息与歌词（LRCLIB 优先，网易云音乐兜底）。"""
    clean_title = str(title or "").strip()
    if not clean_title:
        return None
    clean_artist = str(artist or "").strip() or None
    errors: list[str] = []
    found: dict | None = None
    for provider in (_search_lrclib, _search_netease):
        try:
            result = provider(clean_title, clean_artist, duration, require_lyrics=require_lyrics)
        except BusinessException as exc:
            errors.append(str(exc))
            continue
        if result:
            if found is None:
                found = result
            if not require_lyrics or result.get("lyrics"):
                return result
            # 没有歌词时继续尝试下一个来源补齐歌词
            if found.get("lyrics") is None and result.get("lyrics"):
                found["lyrics"] = result.get("lyrics")
                found["synced"] = result.get("synced", False)
                found["source"] = result.get("source", found.get("source"))
        elif found is None:
            continue
    if found is not None:
        return found
    if errors and len(errors) == 2:
        raise BusinessException(errors[-1])
    return None


def search_lyrics(title: str, artist: str | None = None, duration: int | None = None) -> dict | None:
    return find_track(title, artist, duration, require_lyrics=True)
