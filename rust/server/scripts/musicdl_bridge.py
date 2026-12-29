#!/usr/bin/env python3
"""jt-server musicdl bridge.

Reads a JSON request from stdin, runs musicdl search/download, and writes a JSON
result to the path given as argv[2]. argv[1] is either "search" or "download".
"""

import json
import math
import os
import re
import sys
import traceback
from concurrent.futures import ThreadPoolExecutor


def json_safe(value, depth=0):
    if depth > 12:
        return str(value)
    if value is None or isinstance(value, (str, int, bool)):
        return value
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, bytes):
        try:
            return value.decode("utf-8")
        except Exception:
            return value.hex()
    if isinstance(value, dict):
        return {str(key): json_safe(item, depth + 1) for key, item in value.items()}
    if isinstance(value, (list, tuple, set)):
        return [json_safe(item, depth + 1) for item in value]
    return str(value)


def write_result(path, payload):
    parent = os.path.dirname(os.path.abspath(path))
    if parent:
        os.makedirs(parent, exist_ok=True)
    tmp = f"{path}.tmp"
    with open(tmp, "w", encoding="utf-8") as handle:
        json.dump(payload, handle, ensure_ascii=False)
    os.replace(tmp, path)


COVER_MARKERS_CN = (
    "翻唱",
    "原唱",
    "翻自",
    "伴奏",
    "纯音乐",
    "钢琴版",
    "吉他版",
    "古筝版",
    "二胡版",
    "笛子版",
    "小提琴版",
    "萨克斯",
    "口琴",
    "八音盒",
    "铃声",
    "彩铃",
    "试听",
    "片段",
    "演唱会",
    "现场版",
    "现场",
    "清唱",
    "弹唱",
    "教学",
    "鼓谱",
    "动态鼓谱",
    "串烧",
    "联唱",
    "混音",
    "舞曲",
    "女声版",
    "男声版",
    "童声版",
    "改编",
    "加速版",
    "慢速版",
    "降调",
    "升调",
    "dj版",
    "卡拉ok",
    "和声伴奏",
    "消音",
    "抖音版",
    "完整翻唱",
)

COVER_MARKER_RE = re.compile(
    r"(?i)(?<![a-z0-9])(cover|live|remix|instrumental|karaoke|ktv|demo|acoustic|"
    r"nightcore|speed\s*up|slowed|reverb|8d|mashup|medley|tribute|"
    r"0\.8x|1\.2x)(?![a-z0-9])"
)

# 这些站点必须配置夸克 Cookie 才能初始化/下载，避免因缺少 Cookie 导致整个搜索失败。
QUARK_REQUIRED_SOURCES = {
    "KKWSMusicClient",
    "FiveSongMusicClient",
    "HeishanMusicClient",
    "XiagebaMusicClient",
}


def normalize_for_match(text):
    return re.sub(r"[\s\-_·・,，.。!！?？'\"“”‘’()（）\[\]【】]+", "", extract_text(text).casefold())


def looks_like_cover_or_variant(title, keyword, expected_title, expected_artist):
    raw_title = extract_text(title)
    lowered = raw_title.casefold()
    if any(marker in lowered for marker in COVER_MARKERS_CN):
        return True
    if COVER_MARKER_RE.search(raw_title):
        return True
    # 多曲拼接/串烧通常带有 '+'。
    if "+" in raw_title or "＋" in raw_title:
        return True
    return False


def matches_query(item, keyword, expected_title, expected_artist):
    title = extract_text(item.get("title"))
    artist = extract_text(item.get("artist"))
    normalized_title = normalize_for_match(title)
    normalized_artist = normalize_for_match(artist)
    combined = normalized_title + normalized_artist
    expected_title_norm = normalize_for_match(expected_title)
    expected_artist_norm = normalize_for_match(expected_artist)
    if expected_title_norm and expected_title_norm not in normalized_title:
        return False
    if expected_artist_norm and expected_artist_norm not in normalized_artist:
        return False
    tokens = [
        normalize_for_match(token)
        for token in re.split(r"[\s,，、/]+", extract_text(keyword))
        if normalize_for_match(token)
    ]
    if not tokens:
        return True
    if not any(token in combined for token in tokens):
        return False
    # 明确指定歌手或关键词包含多个词时，要求歌名、歌手分别命中关键词中的词，
    # 避免搜“晴天 周杰伦”时混入其他歌手的翻唱/同名歌曲。
    if len(tokens) >= 2:
        if not any(token in normalized_title for token in tokens):
            return False
        if not any(token in normalized_artist for token in tokens):
            return False
    return True


def build_client_cfg(source, work_dir, limit, quark_cookies):
    cfg = {
        "search_size_per_source": limit,
        "search_size_per_page": min(limit, 10),
        "work_dir": os.path.join(work_dir, source),
        "disable_print": True,
        "max_retries": 2,
    }
    if quark_cookies:
        cfg["quark_parser_config"] = {"cookies": quark_cookies}
    return cfg


def extract_text(value):
    if value is None:
        return ""
    return str(value).strip()


def extract_int(value):
    if value is None or isinstance(value, bool):
        return None
    try:
        number = int(float(value))
    except Exception:
        return None
    return number if number > 0 else None


def run_search(request):
    from musicdl import musicdl

    keyword = extract_text(request.get("keyword"))
    if not keyword:
        raise ValueError("缺少搜索关键词")
    sources = [extract_text(item) for item in (request.get("sources") or [])]
    sources = [item for item in dict.fromkeys(sources) if item]
    if not sources:
        raise ValueError("缺少音乐来源")
    try:
        limit = int(request.get("limit") or 10)
    except Exception:
        limit = 10
    limit = max(1, min(limit, 30))
    work_dir = extract_text(request.get("workDir"))
    if not work_dir:
        raise ValueError("缺少临时目录")
    os.makedirs(work_dir, exist_ok=True)
    quark_cookies = extract_text(request.get("quarkCookies"))
    expected_title = extract_text(request.get("title"))
    expected_artist = extract_text(request.get("artist"))
    include_covers = bool(request.get("includeCovers"))
    errors = []
    if not quark_cookies:
        filtered_sources = []
        for source in sources:
            if source in QUARK_REQUIRED_SOURCES:
                errors.append(
                    {
                        "source": source,
                        "message": "该来源需要配置环境变量 JT_MUSIC_QUARK_COOKIES（夸克网盘 Cookie）后才能下载",
                    }
                )
            else:
                filtered_sources.append(source)
        sources = filtered_sources
    if not sources:
        return {"items": [], "errors": errors}
    cfg = {
        source: build_client_cfg(source, work_dir, limit, quark_cookies)
        for source in sources
    }
    client = musicdl.MusicClient(
        music_sources=sources,
        init_music_clients_cfg=cfg,
        clients_threadings={source: 2 for source in sources},
    )

    def search_one(source):
        try:
            infos = client.music_clients[source].search(
                keyword=keyword,
                num_threadings=2,
                request_overrides={},
                rule={},
            )
            return source, list(infos or []), None
        except Exception as err:
            return source, [], str(err) or err.__class__.__name__

    per_source = {}
    with ThreadPoolExecutor(max_workers=min(len(sources), 6)) as pool:
        for source, infos, err in pool.map(search_one, sources):
            if err:
                errors.append({"source": source, "message": err})
            else:
                per_source[source] = infos

    items = []
    for source in sources:
        seen = set()
        accepted = 0
        for info in per_source.get(source, []):
            if accepted >= limit:
                break
            try:
                if info is None or not getattr(info, "with_valid_download_url", False):
                    continue
                payload = json_safe(info.todict())
            except Exception:
                continue
            if not isinstance(payload, dict):
                continue
            download_url = payload.get("download_url")
            if not isinstance(download_url, str) or not download_url.startswith("http"):
                continue
            item = {
                "musicdlSource": source,
                "rootSource": payload.get("root_source"),
                "identifier": extract_text(payload.get("identifier")),
                "title": extract_text(payload.get("song_name")),
                "artist": extract_text(payload.get("singers")),
                "album": extract_text(payload.get("album")),
                "duration": extract_int(payload.get("duration_s")),
                "ext": extract_text(payload.get("ext")).lstrip(".").lower(),
                "bitrate": extract_int(payload.get("bitrate")),
                "size": extract_int(payload.get("file_size_bytes")),
                "cover": extract_text(payload.get("cover_url")) or None,
                "songInfo": payload,
            }
            if not include_covers:
                if looks_like_cover_or_variant(
                    item["title"], keyword, expected_title, expected_artist
                ):
                    continue
                if not matches_query(item, keyword, expected_title, expected_artist):
                    continue
            dedupe_key = item["identifier"] or download_url
            if dedupe_key in seen:
                continue
            seen.add(dedupe_key)
            accepted += 1
            items.append(item)
    return {"items": items, "errors": errors}


def run_download(request):
    from musicdl import musicdl
    from musicdl.modules import SongInfo

    payload = request.get("songInfo")
    if not isinstance(payload, dict):
        raise ValueError("缺少歌曲信息，请先搜索")
    source = extract_text(payload.get("source"))
    if not source:
        raise ValueError("缺少音乐来源")
    work_dir = extract_text(request.get("workDir"))
    if not work_dir:
        raise ValueError("缺少临时目录")
    os.makedirs(work_dir, exist_ok=True)
    quark_cookies = extract_text(request.get("quarkCookies"))
    cfg = {
        "work_dir": work_dir,
        "disable_print": True,
        "max_retries": 2,
    }
    if quark_cookies:
        cfg["quark_parser_config"] = {"cookies": quark_cookies}
    client = musicdl.MusicClient(
        music_sources=[source],
        init_music_clients_cfg={source: cfg},
        clients_threadings={source: 1},
    )
    song = SongInfo.fromdict(payload)
    ext = extract_text(song.ext or payload.get("ext") or "mp3").lstrip(".").lower()
    if not re.fullmatch(r"[a-z0-9]{1,8}", ext):
        ext = "mp3"
    output_path = os.path.join(work_dir, f"track.{ext}")
    song._save_path = output_path
    song.work_dir = work_dir
    downloaded = client.download(song_infos=[song]) or []
    if not downloaded:
        raise RuntimeError("音乐下载失败（上游未返回可用音频文件）")
    result = downloaded[0]
    path = output_path if os.path.isfile(output_path) else result.save_path
    if not path or not os.path.isfile(path):
        raise RuntimeError("音乐下载失败（未找到下载后的音频文件）")
    stat = os.stat(path)
    if stat.st_size <= 0:
        raise RuntimeError("音乐下载失败（音频文件为空）")
    actual_ext = os.path.splitext(path)[1].lstrip(".").lower() or ext
    return {
        "path": os.path.abspath(path),
        "title": extract_text(result.song_name or payload.get("song_name")),
        "artist": extract_text(result.singers or payload.get("singers")),
        "album": extract_text(result.album or payload.get("album")),
        "duration": extract_int(result.duration_s),
        "ext": actual_ext,
        "format": actual_ext,
        "bitrate": extract_int(result.bitrate),
        "size": stat.st_size,
        "source": source,
        "rootSource": result.root_source,
    }


def main():
    if len(sys.argv) != 3:
        sys.stderr.write("usage: musicdl_bridge.py <search|download> <result.json>\n")
        return 2
    mode, output_path = sys.argv[1], sys.argv[2]
    try:
        request = json.load(sys.stdin)
        if not isinstance(request, dict):
            raise ValueError("请求格式错误")
        if mode == "search":
            data = run_search(request)
        elif mode == "download":
            data = run_download(request)
        else:
            raise ValueError(f"未知模式：{mode}")
        payload = {"ok": True, "data": data}
    except BaseException as err:
        payload = {
            "ok": False,
            "error": str(err) or err.__class__.__name__,
            "trace": traceback.format_exc(limit=4),
        }
    write_result(output_path, payload)
    return 0 if payload.get("ok") else 1


if __name__ == "__main__":
    sys.exit(main())
