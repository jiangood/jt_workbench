from __future__ import annotations

import hashlib
import html
import io
import json
import re
import threading
import time
import urllib.parse
import uuid
import zipfile
from pathlib import Path
from xml.etree import ElementTree as ET

import httpx
from jt_workbench.services import object_storage
from jt_workbench.util import audit_fields

VERSION_UUID = re.compile(
    r"book/(?:baidu/)?([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})/"
)
SUBJECT_ID = re.compile(r"/subject/(\d+)/?")
JSON_LD_RE = re.compile(
    r"<script[^>]*type=[\"']application/ld\+json[\"'][^>]*>(.*?)</script>",
    re.IGNORECASE | re.DOTALL,
)
RATING_RE = re.compile(
    r"<strong[^>]*class=[\"'][^\"']*rating_num[^\"']*[\"'][^>]*>([0-9.]+)</strong>",
    re.IGNORECASE,
)
OG_IMAGE_RE = re.compile(
    r"<meta[^>]+property=[\"']og:image[\"'][^>]+content=[\"']([^\"']+)[\"']",
    re.IGNORECASE,
)
TITLE_SPAN_RE = re.compile(
    r"<span[^>]*property=[\"']v:itemreviewed[\"'][^>]*>(.*?)</span>",
    re.IGNORECASE | re.DOTALL,
)
INFO_BLOCK_RE = re.compile(r"<div[^>]*id=[\"']info[\"'][^>]*>(.*?)</div>", re.IGNORECASE | re.DOTALL)
_caches: dict[str, threading.Lock] = {}
_cache_lock = threading.Lock()


def normalize_cover_url(value: str | None) -> str | None:
    text = (value or "").strip()
    if text.startswith("/admin/book/"):
        return "/api/book/" + text[len("/admin/book/"):]
    return value


def serialize_book(row) -> dict:
    data = audit_fields(row)
    data.update(
        {
            "isbn": row.isbn,
            "title": row.title,
            "author": row.author,
            "summary": row.summary,
            "publisher": row.publisher,
            "pubYear": row.pub_year,
            "coverUrl": normalize_cover_url(row.cover_url),
            "format": row.format,
            "status": row.status,
            "progress": row.progress,
            "readMinutes": row.read_minutes,
            "category": row.category,
            "rating": row.rating,
            "r2Key": row.r2_key,
            "version": version_of(row),
            "filename": row.filename,
            "fmt": row.fmt,
            "size": row.size,
            "sourceCreatedAt": row.source_created_at,
            "doubanId": row.douban_id,
            "doubanUrl": row.douban_url,
            "finishedAt": row.finished_at,
            "lastReadAt": row.last_read_at,
            "readCfi": row.read_cfi,
            "readCfiVersion": row.read_cfi_version,
            "readChapter": row.read_chapter,
        }
    )
    return data


def normalize_progress(value) -> int | None:
    if value is None:
        return None
    try:
        number = float(str(value))
    except (TypeError, ValueError):
        return None
    if number != number or number in (float("inf"), float("-inf")):
        return None
    return int(max(0, min(100, round(number))))


def version_of(book) -> str:
    key = book.r2_key or ""
    match = VERSION_UUID.search(key)
    if match:
        return match.group(1)
    if key.startswith("baidu:"):
        update_time = getattr(book, "update_time", None)
        digest = hashlib.sha1(f"{key}:{book.size or 0}:{update_time or ''}".encode("utf-8")).hexdigest()[:16]
        return f"baidu-{digest}"
    if key.strip():
        return key
    return f"book-{book.id or ''}-{book.size or 0}"


def _safe_segment(value: str | None) -> str:
    if not value or not value.strip():
        return "_"
    if ".." in value or "/" in value or "\\" in value:
        return uuid.uuid5(uuid.NAMESPACE_URL, value).hex
    return value


def cache_root(settings) -> Path:
    return (settings.data_dir / "book_cache").resolve()


def version_dir(settings, book_id: str, version: str) -> Path:
    return cache_root(settings) / _safe_segment(book_id) / _safe_segment(version)


def _normalize_zip_path(path: str | None) -> str | None:
    if not path:
        return None
    text = path.replace("\\", "/").strip().lstrip("/")
    parts: list[str] = []
    for part in text.split("/"):
        if not part or part == ".":
            continue
        if part == "..":
            return None
        parts.append(part)
    return "/".join(parts) if parts else None


def _local(tag: str) -> str:
    return tag.rsplit("}", 1)[-1] if "}" in tag else tag


def resolve_opf_path(zip_file: zipfile.ZipFile) -> str:
    names = {name: name for name in zip_file.namelist()}
    normalized_names = {_normalize_zip_path(name): name for name in names if name}
    container_name = normalized_names.get("META-INF/container.xml")
    if not container_name:
        raise ValueError("EPUB 缺少 META-INF/container.xml")
    try:
        root = ET.fromstring(zip_file.read(container_name))
    except Exception as exc:
        raise ValueError("解析 container.xml 失败") from exc
    for elem in root.iter():
        if _local(elem.tag) == "rootfile":
            full_path = elem.attrib.get("full-path")
            normalized = _normalize_zip_path(full_path)
            if normalized and normalized in normalized_names:
                return normalized
    raise ValueError("EPUB 未声明有效的 OPF 路径")


def _find_entry(zip_file: zipfile.ZipFile, rel_path: str) -> str | None:
    normalized = _normalize_zip_path(rel_path)
    if not normalized:
        return None
    if normalized in zip_file.namelist():
        return normalized
    for name in zip_file.namelist():
        if _normalize_zip_path(name) == normalized:
            return name
    return None


def is_prepared(directory: Path) -> bool:
    return (directory / ".ready").is_file() and (directory / "source.epub").is_file()


def ensure_prepared(settings, book) -> Path:
    if not book.r2_key:
        raise ValueError("这本书还没有 EPUB 文件")
    directory = version_dir(settings, book.id, version_of(book))
    if is_prepared(directory):
        return directory
    lock_key = f"{book.id}\n{version_of(book)}"
    with _cache_lock:
        lock = _caches.setdefault(lock_key, threading.Lock())
    with lock:
        try:
            if is_prepared(directory):
                return directory
            data = object_storage.read_object(settings, book.r2_key)
            _prepare_bytes(directory, data)
            return directory
        finally:
            with _cache_lock:
                _caches.pop(lock_key, None)


def _prepare_bytes(directory: Path, data: bytes, *, allow_existing=False) -> None:
    import shutil

    parent = directory.parent
    parent.mkdir(parents=True, exist_ok=True)
    tmp_dir = parent / f"{directory.name}.tmp-{time.time_ns()}"
    try:
        tmp_dir.mkdir(parents=True, exist_ok=True)
        (tmp_dir / "source.epub").write_bytes(data)
        with zipfile.ZipFile(io.BytesIO(data)) as zf:
            resolve_opf_path(zf)
        (tmp_dir / ".ready").write_text("1", encoding="utf-8")
        if directory.exists():
            shutil.rmtree(directory, ignore_errors=True)
        tmp_dir.rename(directory)
    except Exception:
        shutil.rmtree(tmp_dir, ignore_errors=True)
        raise


def prime_from_bytes(settings, book, data: bytes) -> None:
    if not book.id or not book.r2_key:
        return
    directory = version_dir(settings, book.id, version_of(book))
    if is_prepared(directory):
        return
    _prepare_bytes(directory, data)


def purge_book(settings, book_id: str) -> None:
    import shutil

    if not book_id:
        return
    shutil.rmtree(cache_root(settings) / _safe_segment(book_id), ignore_errors=True)


def _media_type(filename: str) -> str:
    name = (filename or "").lower()
    mapping = [
        ((".xhtml", ".xht", ".html", ".htm"), "application/xhtml+xml"),
        ((".opf",), "application/oebps-package+xml"),
        ((".ncx",), "application/x-dtbncx+xml"),
        ((".xml",), "application/xml"),
        ((".css",), "text/css"),
        ((".js",), "application/javascript"),
        ((".svg",), "image/svg+xml"),
        ((".jpg", ".jpeg"), "image/jpeg"),
        ((".png",), "image/png"),
        ((".gif",), "image/gif"),
        ((".webp",), "image/webp"),
        ((".avif",), "image/avif"),
        ((".bmp",), "image/bmp"),
        ((".ttf",), "font/ttf"),
        ((".otf",), "font/otf"),
        ((".woff",), "font/woff"),
        ((".woff2",), "font/woff2"),
        ((".mp3",), "audio/mpeg"),
        ((".mp4",), "video/mp4"),
        ((".smil",), "application/smil+xml"),
        ((".pls",), "application/pls+xml"),
    ]
    for suffixes, mime in mapping:
        if name.endswith(suffixes):
            return mime
    return "application/octet-stream"


def _is_xml_markup(mime: str) -> bool:
    subtype = mime.split("/", 1)[-1].lower() if "/" in mime else mime.lower()
    return subtype in ("html", "xml") or subtype.endswith("+xml")


def sanitize_xml(data: bytes) -> bytes:
    if not data:
        return data
    if data[:2] == b"\xff\xfe":
        encoding = "utf-16-le"
    elif data[:2] == b"\xfe\xff":
        encoding = "utf-16-be"
    else:
        encoding = "utf-8"
    text = data.decode(encoding, errors="replace")
    cleaned = "".join(
        ch
        for ch in text
        if ch in "\t\n\r"
        or (ord(ch) >= 0x20 and ord(ch) not in (0xFFFE, 0xFFFF) and not (0xD800 <= ord(ch) <= 0xDFFF))
    )
    return cleaned.encode(encoding)


def read_resource(settings, book, version: str, rel_path: str) -> tuple[bytes, str]:
    directory = version_dir(settings, book.id, version)
    if not is_prepared(directory):
        directory = ensure_prepared(settings, book)
    source = directory / "source.epub"
    try:
        with zipfile.ZipFile(source) as zf:
            entry = _find_entry(zf, rel_path)
            if entry is None:
                raise FileNotFoundError(rel_path)
            payload = zf.read(entry)
    except zipfile.BadZipFile as exc:
        raise FileNotFoundError(rel_path) from exc
    mime = _media_type(entry)
    if _is_xml_markup(mime):
        payload = sanitize_xml(payload)
    return payload, mime


def _parse_opf_metadata(zf: zipfile.ZipFile) -> dict:
    opf_path = resolve_opf_path(zf)
    raw = zf.read(opf_path)
    root = ET.fromstring(raw)
    result: dict[str, str] = {}
    creators: list[str] = []
    identifiers: list[tuple[str, str]] = []
    dates: list[str] = []
    for elem in root.iter():
        tag = _local(elem.tag)
        text = "".join(elem.itertext()).strip()
        if not text:
            continue
        if tag == "title" and "title" not in result:
            result["title"] = text
        elif tag == "creator":
            if text not in creators:
                creators.append(text)
        elif tag == "publisher" and "publisher" not in result:
            result["publisher"] = text
        elif tag == "description" and "summary" not in result:
            cleaned = re.sub(r"(?is)<(script|style)[^>]*>.*?</\1>", " ", text)
            cleaned = re.sub(r"<[^>]+>", " ", cleaned)
            cleaned = html.unescape(cleaned)
            cleaned = re.sub(r"\s+", " ", cleaned).strip()
            if cleaned:
                result["summary"] = cleaned[:5000]
        elif tag == "identifier":
            scheme = ""
            for key, val in elem.attrib.items():
                if _local(key) == "scheme":
                    scheme = val.lower()
            identifiers.append((scheme, text))
        elif tag == "date":
            dates.append(text)
    if creators:
        result["author"] = " / ".join(creators)
    for scheme, value in identifiers:
        compact = re.sub(r"[\s-]", "", value)
        if "isbn" in scheme or re.fullmatch(r"(?i)((97[89])?\d{9}[\dX])", compact):
            result["isbn"] = value.strip()
            break
    for value in dates:
        match = re.search(r"(\d{4})(?:[-/](\d{1,2}))?", value)
        if match:
            month = match.group(2)
            if month and 1 <= int(month) <= 12:
                result["pubYear"] = f"{match.group(1)}-{int(month):02d}"
            else:
                result["pubYear"] = match.group(1)
            break
    return result


def _parse_opf_metadata_from_bytes(data: bytes) -> dict:
    with zipfile.ZipFile(io.BytesIO(data)) as zf:
        return _parse_opf_metadata(zf)


def download_bytes(settings, book) -> bytes:
    if not book.r2_key:
        raise ValueError("这本书还没有 EPUB 文件")
    return object_storage.read_object(settings, book.r2_key)


def local_source_file(settings, book) -> Path | None:
    if not book or not book.id or not book.r2_key:
        return None
    source = version_dir(settings, book.id, version_of(book)) / "source.epub"
    return source if source.is_file() else None


def remove_section(settings, book, href: str | None, spine_index: int | None) -> bytes:
    original = download_bytes(settings, book)
    try:
        with zipfile.ZipFile(io.BytesIO(original)) as zf:
            opf_path = resolve_opf_path(zf)
            opf_text = zf.read(opf_path).decode("utf-8", errors="replace")
            item_re = re.compile(r"<item\b[^>]*/?>", re.IGNORECASE)
            spine_ref_re = re.compile(r"<itemref\b[^>]*/?>", re.IGNORECASE)
            items: dict[str, dict] = {}
            item_spans: dict[str, tuple[int, int]] = {}
            for m in item_re.finditer(opf_text):
                tag = m.group(0)
                attrs = dict(re.findall(r'([\w:-]+)\s*=\s*"([^"]*)"', tag))
                item_id = attrs.get("id")
                if item_id:
                    items[item_id] = attrs
                    item_spans[item_id] = (m.start(), m.end())
            spine_refs = list(spine_ref_re.finditer(opf_text))
            refs: list[tuple[str, dict, re.Match]] = []
            for m in spine_refs:
                attrs = dict(re.findall(r'([\w:-]+)\s*=\s*"([^"]*)"', m.group(0)))
                idref = attrs.get("idref")
                if idref:
                    refs.append((idref, attrs, m))
            if len(refs) <= 1:
                raise ValueError("书籍内容过少，无法删除该页")

            def normalize_href(value: str | None) -> str | None:
                if not value:
                    return None
                v = value.split("#", 1)[0].split("?", 1)[0]
                v = urllib.parse.unquote(v).replace("\\", "/")
                while v.startswith("./"):
                    v = v[2:]
                return v.lstrip("/") or None

            target_index = None
            needle = normalize_href(href)
            if needle:
                for idx, (idref, _attrs, _m) in enumerate(refs):
                    item_href = normalize_href(items.get(idref, {}).get("href"))
                    if item_href == needle or (item_href and needle.split("/")[-1] == item_href.split("/")[-1]):
                        target_index = idx
                        break
            if target_index is None and spine_index is not None and 0 <= spine_index < len(refs):
                target_index = spine_index
            if target_index is None:
                raise ValueError("未找到要删除的内容页，请翻到广告页后重试")
            target_idref = refs[target_index][0]
            target_href = items.get(target_idref, {}).get("href") or ""
            manifest_dir = opf_path.rsplit("/", 1)[0] if "/" in opf_path else ""
            resource_path = _normalize_zip_path(
                f"{manifest_dir}/{target_href}" if manifest_dir and not target_href.startswith("/") else target_href
            )

            # 移除所有指向同一 idref 的 itemref 和该 manifest 项
            for m in sorted((r[2] for r in refs if r[0] == target_idref), key=lambda x: x.start(), reverse=True):
                opf_text = opf_text[:m.start()] + opf_text[m.end():]
            if target_idref in item_spans:
                start, end = item_spans[target_idref]
                opf_text = opf_text[:start] + opf_text[end:]

            buffer = io.BytesIO()
            with zipfile.ZipFile(buffer, "w", compression=zipfile.ZIP_DEFLATED) as out:
                for name in zf.namelist():
                    if resource_path and _normalize_zip_path(name) == resource_path:
                        continue
                    if name == opf_path:
                        out.writestr(name, opf_text.encode("utf-8"))
                    else:
                        out.writestr(name, zf.read(name))
            return buffer.getvalue()
    except ValueError:
        raise
    except Exception as exc:
        raise ValueError(f"处理 EPUB 失败：{exc}") from exc


# ---------- Douban ----------

DOUBAN_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/124.0 Safari/537.36"
)


def _http_get(url: str, *, referer: bool = False) -> httpx.Response:
    headers = {
        "User-Agent": DOUBAN_UA,
        "Accept": "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
        "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    }
    if referer:
        headers["Referer"] = "https://book.douban.com/"
    with httpx.Client(follow_redirects=True, timeout=httpx.Timeout(12.0, connect=8.0)) as client:
        return client.get(url, headers=headers)


def _digits(value: str | None) -> str | None:
    if not value:
        return None
    text = re.sub(r"[^0-9Xx]", "", value)
    if len(text) in (10, 13):
        return text.upper()
    return None


def _trim(value) -> str | None:
    if value is None:
        return None
    text = str(value).strip()
    return text or None


def _html_unescape(value: str | None) -> str | None:
    if value is None:
        return None
    return html.unescape(value).replace("\u00a0", " ")


def _strip_tags(value: str | None) -> str | None:
    if value is None:
        return None
    text = re.sub(r"(?is)<script.*?>.*?</script>", " ", value)
    text = re.sub(r"(?is)<style.*?>.*?</style>", " ", text)
    return re.sub(r"(?is)<[^>]+>", " ", text)


def _clean(value: str | None) -> str | None:
    if value is None:
        return None
    text = _html_unescape(_strip_tags(value))
    if text is None:
        return None
    text = re.sub(r"\s+", " ", text).strip()
    if len(text) >= 2 and text[0] == text[-1] and text[0] in ("'", '"'):
        text = text[1:-1].strip()
    return text or None


def _normalize_cover(url: str | None) -> str | None:
    value = _trim(url)
    if not value:
        return None
    if value.startswith("//"):
        value = "https:" + value
    return value.replace("/s/public/", "/l/public/").replace("/spic/", "/lpic/").replace("/mpic/", "/lpic/")


def _find_book_node(node):
    if node is None:
        return None
    if isinstance(node, list):
        for item in node:
            found = _find_book_node(item)
            if found:
                return found
        return None
    if isinstance(node, dict):
        node_type = node.get("@type")
        if isinstance(node_type, list):
            node_type = node_type[0] if node_type else None
        if node_type and str(node_type).lower() in ("book", "product"):
            return node
        if "isbn" in node or ("name" in node and "author" in node):
            return node
        if "@graph" in node:
            return _find_book_node(node.get("@graph"))
    return None


def _json_text(node, *fields) -> str | None:
    if not isinstance(node, dict):
        return None
    for field in fields:
        if field in node and node[field] is not None:
            value = node[field]
            if isinstance(value, (str, int, float, bool)):
                text = str(value).strip()
                if text:
                    return text
            else:
                return json.dumps(value, ensure_ascii=False)
    return None


def _extract_authors(value) -> str | None:
    names: list[str] = []

    def collect(item):
        if item is None:
            return
        if isinstance(item, str):
            names.append(item)
        elif isinstance(item, dict):
            name = item.get("name")
            if name:
                names.append(str(name))

    if isinstance(value, list):
        for item in value:
            collect(item)
    else:
        collect(value)
    cleaned = []
    for name in names:
        text = _clean(name)
        if text and text not in cleaned:
            cleaned.append(text)
    return " / ".join(cleaned) if cleaned else None


def _parse_info_block(html_text: str) -> dict[str, str]:
    match = INFO_BLOCK_RE.search(html_text or "")
    if not match:
        return {}
    block = re.sub(r"(?i)<br\s*/?>", "\n", match.group(1))
    text = html.unescape(_strip_tags(block) or "")
    result: dict[str, str] = {}
    for raw in text.split("\n"):
        line = raw.replace("\u00a0", " ").strip()
        if not line:
            continue
        idx = line.find(":")
        if idx < 0:
            idx = line.find("：")
        if idx <= 0:
            continue
        key = line[:idx].strip()
        val = re.sub(r"\s+", " ", line[idx + 1:]).strip()
        if key and val and key not in result:
            result[key] = val
    return result


def _extract_summary(html_text: str | None) -> str | None:
    if not html_text:
        return None
    candidates: list[str] = []
    for container_id in ("link-report", "content"):
        area = re.search(
            rf"<div[^>]*id=[\"']{re.escape(container_id)}[\"'][^>]*>(.*?)(?:<div[^>]*class=[\"'][^\"']*related_info|<div[^>]*id=[\"']rec-ebook-section)",
            html_text,
            re.IGNORECASE | re.DOTALL,
        )
        scope = area.group(1) if area else html_text
        for intro in re.finditer(
            r"<div[^>]*class=[\"'][^\"']*intro[^\"']*[\"'][^>]*>(.*?)</div>",
            scope,
            re.IGNORECASE | re.DOTALL,
        ):
            candidates.append(intro.group(1))
    cleaned = [_clean(c) for c in candidates]
    cleaned = [c for c in cleaned if c]
    if not cleaned:
        return None
    best = max(cleaned, key=len)
    return best[:4000] + "…" if len(best) > 4000 else best


def douban_lookup(book) -> dict:
    isbn = _digits(book.isbn)
    title = _trim(book.title)
    subject_id = None
    hint: dict = {}
    last_error = None

    if isbn:
        try:
            url = "https://book.douban.com/isbn/" + urllib.parse.quote(isbn) + "/"
            resp = _http_get(url, referer=True)
            if 200 <= resp.status_code < 300:
                final_url = str(resp.url)
                match = SUBJECT_ID.search(final_url)
                if not match:
                    match = SUBJECT_ID.search(resp.text or "")
                if match:
                    subject_id = match.group(1)
        except Exception as exc:
            last_error = f"按 ISBN 查询失败：{exc}"

    if subject_id is None:
        keyword = isbn or title
        if keyword:
            try:
                url = "https://book.douban.com/j/subject_suggest?q=" + urllib.parse.quote(keyword)
                resp = _http_get(url)
                if resp.status_code == 200:
                    data = resp.json()
                    if isinstance(data, list):
                        for item in data:
                            if not isinstance(item, dict):
                                continue
                            item_type = str(item.get("type") or "").lower()
                            item_url = _json_text(item, "url", "link")
                            sid = _json_text(item, "id", "subject_id")
                            if not sid and item_url:
                                m = SUBJECT_ID.search(item_url)
                                sid = m.group(1) if m else None
                            book_like = item_type in ("b", "book") or (item_url and "/subject/" in item_url)
                            if sid and book_like:
                                subject_id = sid
                                hint = {
                                    "title": _json_text(item, "title", "name"),
                                    "pic": _normalize_cover(_json_text(item, "pic", "img", "cover", "image")),
                                    "author": _json_text(item, "author_name"),
                                    "year": _json_text(item, "year"),
                                }
                                break
                        if subject_id is None:
                            for item in data:
                                if not isinstance(item, dict):
                                    continue
                                item_url = _json_text(item, "url", "link")
                                sid = _json_text(item, "id", "subject_id")
                                if not sid and item_url:
                                    m = SUBJECT_ID.search(item_url)
                                    sid = m.group(1) if m else None
                                if sid:
                                    subject_id = sid
                                    hint = {
                                        "title": _json_text(item, "title", "name"),
                                        "pic": _normalize_cover(_json_text(item, "pic", "img", "cover", "image")),
                                        "author": _json_text(item, "author_name"),
                                        "year": _json_text(item, "year"),
                                    }
                                    break
            except Exception as exc:
                msg = f"按书名/关键词查询失败：{exc}"
                last_error = msg if not last_error else f"{last_error}；{msg}"

    if not subject_id:
        reason = last_error or "未在豆瓣找到匹配图书"
        raise ValueError(reason + "。可先补充准确的 ISBN 或书名后重试。")

    subject_url = f"https://book.douban.com/subject/{subject_id}/"
    resp = _http_get(subject_url, referer=True)
    if resp.status_code == 404:
        raise ValueError("豆瓣条目不存在或无法访问")
    if resp.status_code >= 400:
        raise ValueError(f"HTTP {resp.status_code}")
    html_text = resp.text or ""
    out: dict = {"doubanId": subject_id, "doubanUrl": subject_url}
    for match in JSON_LD_RE.finditer(html_text):
        raw_json = _html_unescape(match.group(1).strip())
        if not raw_json:
            continue
        try:
            data = json.loads(raw_json)
        except ValueError:
            continue
        book_node = _find_book_node(data)
        if book_node:
            if _json_text(book_node, "name", "title"):
                out.setdefault("title", _clean(_json_text(book_node, "name", "title")))
            if _extract_authors(book_node.get("author")):
                out.setdefault("author", _clean(_extract_authors(book_node.get("author"))))
            if _digits(_json_text(book_node, "isbn")):
                out.setdefault("isbn", _digits(_json_text(book_node, "isbn")))
            if _normalize_cover(_json_text(book_node, "image", "thumbnailUrl")):
                out.setdefault("coverUrl", _normalize_cover(_json_text(book_node, "image", "thumbnailUrl")))
            if _json_text(book_node, "url"):
                out["doubanUrl"] = _json_text(book_node, "url")
            break
    if not out.get("title"):
        match = TITLE_SPAN_RE.search(html_text)
        if match:
            out["title"] = _clean(match.group(1))
    if not out.get("coverUrl"):
        match = OG_IMAGE_RE.search(html_text)
        if match:
            out["coverUrl"] = _normalize_cover(match.group(1))
    if not out.get("coverUrl") and hint.get("pic"):
        out["coverUrl"] = hint["pic"]
    if not out.get("title") and hint.get("title"):
        out["title"] = _clean(hint["title"])
    if not out.get("author") and hint.get("author"):
        out["author"] = _clean(hint["author"])
    match = RATING_RE.search(html_text)
    if match:
        try:
            rating = float(match.group(1))
            if rating > 0:
                out["rating"] = f"{rating:.1f}"
        except ValueError:
            pass
    info = _parse_info_block(html_text)
    if not out.get("author"):
        out["author"] = _clean(info.get("作者"))
    if not out.get("publisher"):
        out["publisher"] = _clean(info.get("出版社") or info.get("出品方"))
    if not out.get("isbn"):
        out["isbn"] = _digits(info.get("ISBN")) or _trim(info.get("ISBN"))
    if not out.get("pubYear"):
        out["pubYear"] = _clean(info.get("出版年") or info.get("出版时间") or hint.get("year"))
    summary = _extract_summary(html_text)
    if summary:
        out["summary"] = summary
    out["doubanUrl"] = f"https://book.douban.com/subject/{subject_id}/"
    return {k: v for k, v in out.items() if v not in (None, "")}


def is_allowed_douban_cover(url: str | None) -> bool:
    if not url or not url.strip():
        return False
    value = url.strip()
    if not re.match(r"(?i)^https?://", value):
        return False
    try:
        host = (urllib.parse.urlparse(value).hostname or "").lower()
    except Exception:
        return False
    return (
        host == "douban.com"
        or host.endswith(".douban.com")
        or host == "doubanio.com"
        or host.endswith(".doubanio.com")
    )


def fetch_cover(url: str) -> tuple[bytes, str]:
    headers = {
        "User-Agent": DOUBAN_UA,
        "Referer": "https://book.douban.com/",
    }
    with httpx.Client(follow_redirects=True, timeout=httpx.Timeout(12.0, connect=8.0)) as client:
        resp = client.get(url, headers=headers)
    if resp.status_code < 200 or resp.status_code >= 300:
        raise ValueError(f"HTTP {resp.status_code}")
    content_type = resp.headers.get("content-type") or "image/jpeg"
    if not content_type.startswith("image/"):
        content_type = "image/jpeg"
    return resp.content, content_type


def title_from_filename(filename: str) -> str:
    match = re.search(r"《([^》]+)》", filename)
    if match and match.group(1).strip():
        return match.group(1).strip()
    base = re.sub(r"\.[^.]+$", "", filename).strip()
    return base or filename


def download_filename(book) -> str:
    def clean(name: str | None) -> str:
        if not name:
            return ""
        text = name.replace("\\", "_").replace("/", "_")
        text = re.sub(r"[\x00-\x1f\"<>|:*?]", "_", text)
        return text.strip()

    name = clean(book.filename)
    if name:
        return name if name.lower().endswith(".epub") else name + ".epub"
    title = clean(book.title) or clean(book.id)
    return (title or "book") + ".epub"
