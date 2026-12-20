from __future__ import annotations

import hashlib
import io
import re
import threading
import time
import urllib.parse
import uuid
import zipfile
from pathlib import Path
from xml.etree import ElementTree as ET

from jt_workbench.services import object_storage

VERSION_UUID = re.compile(
    r"book/(?:baidu/)?([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})/"
)
_caches: dict[str, threading.Lock] = {}
_cache_lock = threading.Lock()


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
