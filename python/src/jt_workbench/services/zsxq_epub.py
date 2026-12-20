from __future__ import annotations

import hashlib
import html as html_lib
import re
import time
import zipfile
from datetime import datetime
from io import BytesIO

from bs4 import BeautifulSoup, NavigableString, Tag
from sqlalchemy import or_, select

from jt_workbench.models import (
    ZsxqComment,
    ZsxqEpubState,
    ZsxqFile,
    ZsxqGroup,
    ZsxqTopic,
)
from jt_workbench.services import object_storage

EPUB_FOLDER = "知识星球"
EPUB_KEY_PREFIX = f"{object_storage.KEY_PREFIX}{EPUB_FOLDER}/"
EPUB_MEDIA_TYPE = "application/epub+zip"
XML_CONTROL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f]")
ALLOWED_HTML_TAGS = {
    "p", "div", "section", "article", "main", "header", "footer", "aside", "figure", "figcaption",
    "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li", "blockquote", "pre", "code",
    "strong", "b", "em", "i", "u", "s", "del", "span", "a", "br", "hr",
    "table", "thead", "tbody", "tfoot", "tr", "th", "td",
}
DROP_HTML_TAGS = {"script", "style", "iframe", "object", "embed", "form", "input", "button", "noscript", "svg", "math"}
IMAGE_EXTS = {
    "image/png": "png",
    "image/webp": "webp",
    "image/gif": "gif",
    "image/jpeg": "jpg",
}


def _safe_text(value) -> str:
    return XML_CONTROL_RE.sub("", "" if value is None else str(value))


def _escape(value) -> str:
    return html_lib.escape(_safe_text(value), quote=False)


def _escape_attr(value) -> str:
    return html_lib.escape(_safe_text(value), quote=True)


def _safe_http_url(value: str | None) -> str:
    url = _safe_text(value or "").strip()
    if url.lower().startswith("http://") or url.lower().startswith("https://"):
        return url
    return ""


def _serialize_html_node(node) -> str:
    if isinstance(node, NavigableString):
        return _escape(str(node))
    if not isinstance(node, Tag):
        return ""
    tag = (node.name or "").lower()
    if tag in DROP_HTML_TAGS:
        return ""
    if tag == "img":
        src = _safe_http_url(node.get("src") or node.get("data-src"))
        alt = _safe_text(node.get("alt") or "图片").strip() or "图片"
        if not src:
            return ""
        return f'<a href="{_escape_attr(src)}">{_escape(alt)}</a>'
    if tag not in ALLOWED_HTML_TAGS:
        return "".join(_serialize_html_node(child) for child in node.children)
    children = "".join(_serialize_html_node(child) for child in node.children)
    if tag == "a":
        href = _safe_http_url(node.get("href"))
        if not href:
            return children
        return f'<a href="{_escape_attr(href)}">{children}</a>'
    if tag == "br":
        return "<br/>"
    if tag == "hr":
        return "<hr/>"
    if tag in ("p", "div", "section", "article", "main", "header", "footer", "aside", "figure", "figcaption"):
        # 保留块内联标签，统一输出为 p，避免 EPUB 解析器遇到未知外层结构
        return f"<p>{children}</p>" if tag in ("p",) else f"<div>{children}</div>"
    if tag in ("ul", "ol", "li", "blockquote", "pre", "code", "table", "thead", "tbody", "tfoot", "tr", "th", "td"):
        return f"<{tag}>{children}</{tag}>"
    if tag in ("h1", "h2", "h3", "h4", "h5", "h6"):
        return f"<{tag}>{children}</{tag}>"
    return f"<{tag}>{children}</{tag}>" if tag in ("strong", "b", "em", "i", "u", "s", "del", "span") else children


def sanitize_article_html(raw: str | None) -> str:
    """把专栏正文 HTML 清洗为可嵌入 EPUB 的简单 XHTML 片段。"""
    source = _safe_text(raw or "").strip()
    if not source:
        return ""
    try:
        soup = BeautifulSoup(source, "html.parser")
    except Exception:
        return f"<p>{_escape(source)}</p>"
    parts: list[str] = []
    for child in soup.children:
        fragment = _serialize_html_node(child)
        if fragment:
            parts.append(fragment)
    return "".join(parts)


def _rich_html(raw: str | None) -> str:
    from jt_workbench.services import zsxq as zsxq_service

    return zsxq_service.rich_to_html(_safe_text(raw or ""))


def _plain_text(raw: str | None) -> str:
    from jt_workbench.services import zsxq as zsxq_service

    return zsxq_service._strip_html(raw)  # noqa: SLF001


def _format_time(value: str | None) -> str:
    text = _safe_text(value or "").strip()
    if not text:
        return ""
    if "T" in text:
        return text.replace("T", " ")[:16]
    return text[:16]


def _format_size(value) -> str:
    try:
        size = int(value or 0)
    except (TypeError, ValueError):
        size = 0
    if size <= 0:
        return ""
    if size < 1024:
        return f"{size} B"
    if size < 1024 * 1024:
        return f"{size / 1024:.1f} KB"
    return f"{size / 1024 / 1024:.1f} MB"


def _topic_heading(topic: ZsxqTopic) -> str:
    title = _safe_text(topic.article_title or "").strip()
    if title:
        return title[:120]
    digest = _safe_text(topic.digest or "").replace("<br/>", "\n").replace("<br>", "\n")
    for line in digest.splitlines():
        text = _plain_text(line).strip()
        if text:
            return text if len(text) <= 60 else text[:60] + "…"
    if topic.question_text:
        text = _plain_text(topic.question_text).strip()
        if text:
            return text if len(text) <= 60 else text[:60] + "…"
    stamp = _format_time(topic.source_create_time)
    return f"话题 {stamp[:10]}" if stamp else "话题"


def _image_ext(key: str, data: bytes) -> str:
    if data[:3] == b"\xff\xd8\xff":
        return "jpg"
    if data[:4] == b"\x89PNG":
        return "png"
    if data[:4] == b"GIF8":
        return "gif"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "webp"
    lower = (key or "").lower()
    if lower.endswith(".png"):
        return "png"
    if lower.endswith(".webp"):
        return "webp"
    if lower.endswith(".gif"):
        return "gif"
    return "jpg"


class _ImageCollector:
    def __init__(self, settings):
        self.settings = settings
        self.files: dict[str, tuple[str, str]] = {}  # key -> (relative file name, media type)
        self._keys: list[str] = []

    def add(self, key: str | None) -> str | None:
        value = str(key or "").strip()
        image_prefix = object_storage.namespace_prefix("zsxq-image")
        if not value or not (value.startswith("zsxq-img/") or value.startswith(image_prefix)):
            return None
        if value in self.files:
            return self.files[value][0]
        try:
            if not object_storage.object_exists(self.settings, value):
                return None
            data = object_storage.read_object(self.settings, value)
        except Exception:
            return None
        if not data:
            return None
        ext = _image_ext(value, data)
        name = f"images/img-{len(self.files) + 1:04d}.{ext}"
        media = {"png": "image/png", "webp": "image/webp", "gif": "image/gif"}.get(ext, "image/jpeg")
        self.files[value] = (name, media)
        self._keys.append(value)
        return name

    def data(self, key: str) -> bytes:
        return object_storage.read_object(self.settings, key)

    def ordered(self) -> list[tuple[str, str, str]]:
        return [(self.files[key][0], self.files[key][1], key) for key in self._keys]


def _images_html(collector: _ImageCollector, keys: list[str], alt_prefix: str = "图片") -> str:
    parts: list[str] = []
    index = 0
    for key in keys:
        name = collector.add(key)
        if not name:
            continue
        index += 1
        parts.append(f'<p><img src="../{name}" alt="{alt_prefix} {index}"/></p>')
    return "".join(parts)


def _parse_keys(raw: str | None) -> list[str]:
    if not raw:
        return []
    import json

    try:
        data = json.loads(raw)
    except ValueError:
        return []
    if not isinstance(data, list):
        return []
    return [str(item).strip() for item in data if item and str(item).strip()]


def _topic_body(
    collector: _ImageCollector,
    topic: ZsxqTopic,
    comments: list[ZsxqComment],
    files: list[ZsxqFile],
    owner_name: str | None,
) -> tuple[str, list[str]]:
    """返回话题正文 XHTML 与用于章节标题/目录的标题。"""
    parts: list[str] = []
    title = _topic_heading(topic)
    meta_bits: list[str] = []
    if topic.author:
        owner_mark = "（星主）" if owner_name and topic.author == owner_name else ""
        meta_bits.append(_escape(f"{topic.author}{owner_mark}"))
    if topic.source_create_time:
        meta_bits.append(_escape(_format_time(topic.source_create_time)))
    if topic.digested:
        meta_bits.append("精华")
    if meta_bits:
        parts.append(f'<p class="meta">{" · ".join(meta_bits)}</p>')

    article = sanitize_article_html(topic.article_content)
    if topic.article_title:
        parts.append(f"<h1>{_escape(topic.article_title)}</h1>")
    if article:
        parts.append(article)
    elif (topic.type or "").lower() == "q&a":
        question = _rich_html(topic.question_text)
        answer = _rich_html(topic.answer_text)
        if question:
            parts.append('<div class="qa"><p class="label">提问</p>' + f"<p>{question}</p></div>")
        if topic.questionee:
            parts.append(f'<p class="meta">被提问人：{_escape(topic.questionee)}</p>')
        if answer:
            prefix = f"回答（{_escape(topic.answer_owner)}）" if topic.answer_owner else "回答"
            parts.append(f'<div class="qa"><p class="label">{prefix}</p><p>{answer}</p></div>')
        elif topic.answered is False:
            parts.append('<p class="meta">等待回答</p>')
    else:
        digest = _rich_html(topic.digest)
        if digest:
            parts.append(f"<p>{digest}</p>")

    image_keys = _parse_keys(topic.images)
    images = _images_html(collector, image_keys, "帖子图片")
    if images:
        parts.append(f'<div class="images">{images}</div>')

    if files:
        items = []
        for row in files:
            name = _safe_text(row.name or row.file_id or "附件").strip()
            size = _format_size(row.file_size)
            items.append(f"<li>{_escape(name)}{f'（{_escape(size)}）' if size else ''}</li>")
        if items:
            parts.append('<div class="files"><p class="label">附件</p><ul>' + "".join(items) + "</ul></div>")

    if comments:
        parts.append(f'<div class="comments"><h2>评论（{len(comments)}）</h2>')
        for comment in comments:
            author = _safe_text(comment.author or "匿名").strip() or "匿名"
            owner_mark = "（星主）" if owner_name and comment.author == owner_name else ""
            head = f"{_escape(author)}{owner_mark}"
            if comment.reply_to:
                head += f" 回复 {_escape(comment.reply_to)}"
            stamp = _format_time(comment.source_create_time)
            if stamp:
                head += f" · {_escape(stamp)}"
            parts.append('<div class="comment">')
            parts.append(f'<p class="meta">{head}</p>')
            text_html = _rich_html(comment.text)
            if text_html:
                parts.append(f"<p>{text_html}</p>")
            comment_images = _images_html(collector, _parse_keys(comment.images), "评论图片")
            if comment_images:
                parts.append(f'<div class="images">{comment_images}</div>')
            parts.append("</div>")
        parts.append("</div>")

    if not parts:
        parts.append("<p>（无内容）</p>")
    return "".join(parts), title


def _xhtml(title: str, body: str) -> str:
    return (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<!DOCTYPE html>\n'
        '<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="zh-CN" lang="zh-CN">\n'
        f'<head><meta charset="utf-8"/><title>{_escape(title)}</title>'
        '<link rel="stylesheet" type="text/css" href="../style.css"/></head>\n'
        f'<body>{body}</body>\n'
        "</html>\n"
    )


_STYLE_CSS = """body { font-family: serif; line-height: 1.8; margin: 1em; }
h1 { font-size: 1.35em; line-height: 1.4; margin: 0.2em 0 0.6em; }
h2 { font-size: 1.1em; margin: 1.4em 0 0.5em; }
p { margin: 0.55em 0; white-space: pre-wrap; }
.meta { color: #777; font-size: 0.85em; }
.label { font-weight: bold; color: #2f6b4f; margin-top: 0.8em; }
blockquote { border-left: 3px solid #2f6b4f; margin: 0.6em 0; padding-left: 0.8em; color: #555; }
img { max-width: 100%; height: auto; }
img { display: block; margin: 0.6em auto; }
.comment { border-top: 1px solid #e5e2d8; padding-top: 0.5em; margin-top: 0.8em; }
.images { margin: 0.6em 0; }
ul { padding-left: 1.4em; }
"""


def _deterministic_zip(entries: list[tuple[str, bytes]], mimetype: bool = True) -> bytes:
    buffer = BytesIO()
    stamp = (2020, 1, 1, 0, 0, 0)
    with zipfile.ZipFile(buffer, "w") as zf:
        if mimetype:
            info = zipfile.ZipInfo("mimetype", date_time=stamp)
            info.compress_type = zipfile.ZIP_STORED
            info.external_attr = 0o644 << 16
            zf.writestr(info, EPUB_MEDIA_TYPE.encode("ascii"))
        for name, data in entries:
            info = zipfile.ZipInfo(name, date_time=stamp)
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o644 << 16
            zf.writestr(info, data)
    return buffer.getvalue()


def build_group_epub(settings, db, group: ZsxqGroup) -> tuple[bytes, int]:
    """按星球聚合已同步的可见话题/评论/图片，生成单个 EPUB 文件字节。"""
    topics = db.execute(
        select(ZsxqTopic)
        .where(
            ZsxqTopic.group_id == group.id,
            or_(ZsxqTopic.visible.is_(None), ZsxqTopic.visible.is_(True)),
        )
        .order_by(ZsxqTopic.source_create_time.asc(), ZsxqTopic.id.asc())
    ).scalars().all()
    comments_rows = db.execute(
        select(ZsxqComment)
        .where(ZsxqComment.group_id == group.id)
        .order_by(
            ZsxqComment.topic_id.asc(),
            ZsxqComment.source_create_time.asc(),
            ZsxqComment.create_time.asc(),
            ZsxqComment.id.asc(),
        )
    ).scalars().all()
    comments_by_topic: dict[str, list[ZsxqComment]] = {}
    for row in comments_rows:
        comments_by_topic.setdefault(row.topic_id or "", []).append(row)
    files_rows = db.execute(select(ZsxqFile).where(ZsxqFile.group_id == group.id)).scalars().all()
    files_by_topic: dict[str, list[ZsxqFile]] = {}
    for row in files_rows:
        files_by_topic.setdefault(row.topic_id or "", []).append(row)

    collector = _ImageCollector(settings)
    chapters: list[tuple[str, str, str]] = []  # id, href, title
    chapter_entries: list[tuple[str, bytes]] = []
    for index, topic in enumerate(topics, start=1):
        title = _topic_heading(topic)
        body, title = _topic_body(
            collector,
            topic,
            comments_by_topic.get(topic.topic_id or topic.id or "", []),
            files_by_topic.get(topic.topic_id or topic.id or "", []),
            group.owner,
        )
        chapter_id = f"topic-{index:04d}"
        href = f"text/{chapter_id}.xhtml"
        chapters.append((chapter_id, href, title))
        chapter_entries.append((f"OEBPS/{href}", _xhtml(title, body).encode("utf-8")))

    if not chapters:
        return b"", 0

    book_title = _safe_text(group.name or group.id or "知识星球").strip() or "知识星球"
    author = _safe_text(group.owner or "").strip() or "知识星球"
    book_id = "urn:uuid:" + hashlib.sha1(f"jt-zsxq:{group.id}".encode("utf-8")).hexdigest()[:32]
    cover_meta = f"<dc:date>{datetime.now().strftime('%Y-%m-%d')}</dc:date>"
    manifest_items = [
        '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>',
        '<item id="css" href="style.css" media-type="text/css"/>',
    ]
    spine_items: list[str] = []
    for chapter_id, href, _title in chapters:
        manifest_items.append(f'<item id="{chapter_id}" href="{href}" media-type="application/xhtml+xml"/>')
        spine_items.append(f'<itemref idref="{chapter_id}"/>')
    image_entries: list[tuple[str, bytes]] = []
    for idx, (name, media, key) in enumerate(collector.ordered(), start=1):
        image_id = f"img-{idx:04d}"
        manifest_items.append(f'<item id="{image_id}" href="{name}" media-type="{media}"/>')
        image_entries.append((f"OEBPS/{name}", collector.data(key)))

    opf = (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid">\n'
        '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">'
        f'<dc:identifier id="bookid">{book_id}</dc:identifier>'
        f"<dc:title>{_escape(book_title)}</dc:title>"
        f"<dc:creator>{_escape(author)}</dc:creator>"
        '<dc:language>zh-CN</dc:language>'
        f"{cover_meta}"
        "</metadata>\n"
        f'<manifest>{"".join(manifest_items)}</manifest>\n'
        f'<spine>{"".join(spine_items)}</spine>\n'
        "</package>\n"
    )
    toc_items: list[str] = []
    for _chapter_id, href, title in chapters:
        path_part, _sep, fragment = href.partition("#")
        label = _escape(title)
        toc_items.append(f'<li><a href="{_escape_attr(path_part)}{"#" + _escape_attr(fragment) if fragment else ""}">{label}</a></li>')
    nav = _xhtml(
        "目录",
        '<nav xmlns:epub="http://www.idpf.org/2007/ops" epub:type="toc" id="toc">'
        f'<h1>目录</h1><ol>{"".join(toc_items)}</ol></nav>',
    )
    container = (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">'
        '<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>'
        "</container>\n"
    )
    entries: list[tuple[str, bytes]] = [
        ("META-INF/container.xml", container.encode("utf-8")),
        ("OEBPS/content.opf", opf.encode("utf-8")),
        ("OEBPS/nav.xhtml", nav.encode("utf-8")),
        ("OEBPS/style.css", _STYLE_CSS.encode("utf-8")),
        *chapter_entries,
        *image_entries,
    ]
    return _deterministic_zip(entries), len(chapters)


def _safe_epub_filename(db, group: ZsxqGroup, state: ZsxqEpubState | None) -> str:
    raw = _safe_text(group.name or group.id or "知识星球").strip() or "知识星球"
    raw = raw.replace("\r", " ").replace("\n", " ").strip() or "知识星球"
    filename = object_storage.sanitize_object_filename(f"{raw}.epub")
    if not filename.lower().endswith(".epub"):
        filename = object_storage.sanitize_object_filename(f"{filename}.epub")
    base = filename[:-5]
    candidate = filename
    existing = db.execute(
        select(ZsxqEpubState).where(ZsxqEpubState.file_name == candidate)
    ).scalars().all()
    if any(row.group_id != group.id for row in existing):
        suffix = "_" + str(group.id or "")[-6:]
        candidate = object_storage.sanitize_object_filename(f"{base}{suffix}.epub")
    return candidate


def _log(logger, message: str, *, warn: bool = False) -> None:
    if logger is None:
        return
    try:
        if warn and hasattr(logger, "warn"):
            logger.warn(message)
        elif hasattr(logger, "info"):
            logger.info(message)
    except Exception:
        pass


def regenerate_group_epub(settings, db, group_id: str, logger=None) -> dict:
    """重新生成指定星球的网盘 EPUB；内容未变化且网盘文件仍存在时跳过上传。"""
    gid = _safe_text(group_id).strip()
    if not gid:
        return {"generated": False, "skipped": True, "message": "缺少星球 ID"}
    if object_storage.backend_type(settings) != "BAIDU":
        _log(logger, "网盘 EPUB 跳过：当前存储后端不是百度网盘", warn=True)
        return {"generated": False, "skipped": True, "message": "当前存储后端不是百度网盘"}
    group = db.get(ZsxqGroup, gid)
    if group is None:
        return {"generated": False, "skipped": True, "message": "星球不存在"}
    try:
        payload, topic_count = build_group_epub(settings, db, group)
    except Exception as exc:
        _log(logger, f"知识星球「{group.name or gid}」EPUB 生成失败：{exc}", warn=True)
        return {"generated": False, "skipped": False, "message": f"EPUB 生成失败：{exc}"}
    state = db.get(ZsxqEpubState, gid)
    if not payload or topic_count <= 0:
        return {"generated": False, "skipped": True, "message": "暂无可生成的话题"}
    digest = hashlib.sha256(payload).hexdigest()
    filename = _safe_epub_filename(db, group, state)
    rel_path = f"{EPUB_FOLDER}/{filename}"
    key = f"{EPUB_KEY_PREFIX}{filename}"
    old_path = state.file_path if state is not None else None
    if state is not None and state.content_hash == digest and state.file_path == rel_path:
        try:
            still_exists = object_storage.object_exists(settings, key)
        except Exception:
            still_exists = False
        if still_exists:
            state.topic_count = topic_count
            state.file_size = len(payload)
            state.generated_at = int(time.time() * 1000)
            db.add(state)
            db.flush()
            return {"generated": False, "skipped": True, "message": "内容未变化"}
    try:
        object_storage.save_object(settings, key, payload)
    except Exception as exc:
        _log(logger, f"知识星球「{group.name or gid}」EPUB 上传网盘失败：{exc}", warn=True)
        return {"generated": False, "skipped": False, "message": f"EPUB 上传网盘失败：{exc}"}
    if state is None:
        state = ZsxqEpubState(group_id=gid)
        db.add(state)
    state.file_name = filename
    state.file_path = rel_path
    state.content_hash = digest
    state.topic_count = topic_count
    state.file_size = len(payload)
    state.generated_at = int(time.time() * 1000)
    db.flush()
    if old_path and old_path != rel_path:
        try:
            object_storage.delete_object(settings, f"{object_storage.KEY_PREFIX}{old_path}")
        except Exception as exc:
            _log(logger, f"知识星球旧 EPUB 清理失败（{old_path}）：{exc}", warn=True)
    _log(logger, f"知识星球「{group.name or gid}」EPUB 已更新到网盘：{rel_path}（{topic_count} 条话题）")
    return {
        "generated": True,
        "skipped": False,
        "path": rel_path,
        "size": len(payload),
        "topics": topic_count,
        "message": f"已生成 {rel_path}",
    }


def sync_group_epubs(settings, db, group_ids, logger=None, *, include_missing: bool = True) -> dict:
    """批量重新生成受影响星球的 EPUB；默认同时补生成尚无状态记录的公司。"""
    targets: list[str] = []
    for raw in group_ids or []:
        gid = _safe_text(raw).strip()
        if gid and gid not in targets:
            targets.append(gid)
    if include_missing:
        for group in db.execute(select(ZsxqGroup)).scalars().all():
            if group.enabled is False:
                continue
            if group.id not in targets and db.get(ZsxqEpubState, group.id) is None:
                targets.append(group.id)
    generated = skipped = failed = 0
    paths: list[str] = []
    for gid in targets:
        result = regenerate_group_epub(settings, db, gid, logger)
        if result.get("generated"):
            generated += 1
            if result.get("path"):
                paths.append(result["path"])
        elif result.get("skipped"):
            skipped += 1
        else:
            failed += 1
    return {"generated": generated, "skipped": skipped, "failed": failed, "paths": paths}


def remove_group_epubs(db, settings, group_id: str | None = None) -> None:
    """清空/删除星球数据时移除对应网盘 EPUB 及状态记录。"""
    gid = _safe_text(group_id).strip() or None
    stmt = select(ZsxqEpubState)
    if gid:
        stmt = stmt.where(ZsxqEpubState.group_id == gid)
    rows = db.execute(stmt).scalars().all()
    if not rows:
        return
    if object_storage.backend_type(settings) == "BAIDU":
        for row in rows:
            if row.file_path:
                try:
                    object_storage.delete_object(settings, f"{object_storage.KEY_PREFIX}{row.file_path}")
                except Exception:
                    pass
    for row in rows:
        db.delete(row)
    db.flush()
