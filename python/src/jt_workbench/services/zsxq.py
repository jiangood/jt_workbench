from __future__ import annotations

import hashlib
import html as html_lib
import json
import mimetypes
import random
import re
import threading
import time
import urllib.parse
import uuid

import httpx
from sqlalchemy import or_, select

from typing import Any

from jt_workbench.errors import BusinessException
from jt_workbench.util import now, uuid7
from jt_workbench.models import (
    ZsxqColumn,
    ZsxqComment,
    ZsxqFile,
    ZsxqGroup,
    ZsxqJobState,
    ZsxqSyncState,
    ZsxqTopic,
)
from jt_workbench.services import object_storage
from jt_workbench.services import zsxq_netdisk

BASE_URL = "https://api.zsxq.com"
WEB_ORIGIN = "https://wx.zsxq.com"
APP_VERSION = "2.83.0"
APP_UA = f"xiaomiquan/{APP_VERSION} SDK/1.0.0"
LEGACY_IMAGE_PREFIX = "zsxq-img/"
LEGACY_FILE_PREFIX = "zsxq-file/"
IMAGE_PREFIX = object_storage.namespace_prefix("zsxq-image")
FILE_PREFIX = object_storage.namespace_prefix("zsxq-file")


def image_prefix(settings) -> str:
    return IMAGE_PREFIX if object_storage.backend_type(settings) == "BAIDU" else LEGACY_IMAGE_PREFIX


def file_prefix(settings) -> str:
    return FILE_PREFIX if object_storage.backend_type(settings) == "BAIDU" else LEGACY_FILE_PREFIX


def is_managed_image_key(key: str | None) -> bool:
    value = str(key or "").strip()
    return value.startswith(IMAGE_PREFIX) or value.startswith(LEGACY_IMAGE_PREFIX)
TOPICS_PER_PAGE = 20


def _deadline_reached(deadline: float | None) -> bool:
    return deadline is not None and time.monotonic() >= deadline
RUN_LOCK = threading.Lock()
DOWNLOAD_LOCKS: dict[str, threading.Lock] = {}
DOWNLOAD_LOCKS_LOCK = threading.Lock()


class ZsxqApiError(Exception):
    def __init__(self, code: int, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


def _access_token(cookie: str | None) -> str:
    for part in (cookie or "").split(";"):
        item = part.strip()
        if "=" in item:
            key, value = item.split("=", 1)
            if key.strip() == "zsxq_access_token":
                return value.strip()
    return ""


def _device_id(cookie: str) -> str:
    digest = hashlib.md5(f"jt-workbench-zsxq:{cookie}".encode("utf-8")).hexdigest()
    return f"{digest[:9]}-{digest[9:13]}-{digest[13:17]}-{digest[17:21]}-{digest[21:]}"


def _zsxq_id() -> str:
    hex32 = uuid.uuid4().hex
    return f"{hex32[:9]}-{hex32[9:13]}-{hex32[13:17]}-{hex32[17:21]}-{hex32[21:]}"


def normalize_id(value) -> str:
    text = "" if value is None else str(value).strip()
    if re.fullmatch(r"[0-9]+(\.[0-9]+)?[eE]\+?[0-9]+", text):
        try:
            from decimal import Decimal

            return format(Decimal(text), "f")
        except Exception:
            return text
    return text


class ZsxqApiClient:
    def __init__(self, cookie: str, retry_count: int = 3, retry_pause_ms: int = 3000, logger=None):
        self.cookie = (cookie or "").strip()
        self.token = _access_token(self.cookie)
        if not self.token:
            raise ZsxqApiError(401, "zsxq.cookie 中未找到 zsxq_access_token，无法鉴权知识星球请求")
        self.device_id = _device_id(self.cookie)
        self.retry_count = max(0, retry_count)
        self.retry_pause = max(1.0, retry_pause_ms / 1000.0) if retry_pause_ms > 0 else 3.0
        self.logger = logger
        self.total_risk_retries = 0
        self.last_desc = ""

    def _headers(self):
        return {
            "Accept": "application/json, text/plain, */*",
            "Accept-Language": "zh-CN",
            "User-Agent": APP_UA,
            "authorization": self.token,
            "x-request-id": _zsxq_id(),
            "x-version": APP_VERSION,
            "x-aduid": self.device_id,
        }

    def _request(self, path: str, query: dict | None = None) -> dict:
        desc = path
        self.last_desc = desc
        attempt = 0
        risk_attempt = 0
        while True:
            url = BASE_URL + path
            if query:
                url += "?" + urllib.parse.urlencode({k: v for k, v in query.items() if v is not None})
            try:
                with httpx.Client(timeout=httpx.Timeout(20.0, connect=10.0), follow_redirects=False) as client:
                    resp = client.get(url, headers=self._headers())
                status = resp.status_code
                if status >= 500 and attempt < 3:
                    attempt += 1
                    time.sleep(1.0 * attempt)
                    continue
                if status == 429 and risk_attempt < self.retry_count:
                    risk_attempt += 1
                    self.total_risk_retries += 1
                    time.sleep(self.retry_pause * (2 ** (risk_attempt - 1)) + random.random())
                    continue
                try:
                    data = resp.json()
                except ValueError:
                    raise ZsxqApiError(status, f"知识星球响应解析失败（HTTP {status}）")
                if not data.get("succeeded"):
                    code = int(data.get("code") or status)
                    info = str(data.get("info") or "").strip()
                    error = str(data.get("error") or "").strip()
                    message = info if info else (error if error and error not in ("内部错误", "error") else f"知识星球接口错误（code={code}）")
                    if code in (1059, 40001) and risk_attempt < self.retry_count and self.total_risk_retries < 20:
                        risk_attempt += 1
                        self.total_risk_retries += 1
                        time.sleep(self.retry_pause * (2 ** (risk_attempt - 1)) + random.random())
                        continue
                    raise ZsxqApiError(code, message)
                return data.get("resp_data") or {}
            except ZsxqApiError:
                raise
            except Exception as exc:
                if attempt < 2:
                    attempt += 1
                    time.sleep(1.0 * attempt)
                    continue
                raise ZsxqApiError(0, f"知识星球网络请求失败：{exc}") from exc

    def groups(self) -> list[dict]:
        data = self._request("/v2/groups")
        return data.get("groups") or []

    def topics(self, group_id: str, end_time: str | None = None) -> list[dict]:
        query = {"scope": "all", "count": TOPICS_PER_PAGE}
        if end_time:
            query["end_time"] = end_time
        data = self._request(f"/v2/groups/{urllib.parse.quote(group_id)}/topics", query)
        return data.get("topics") or []

    def topic_detail(self, topic_id: str) -> dict | None:
        data = self._request(f"/v2/topics/{urllib.parse.quote(topic_id)}")
        return data.get("topic")

    def comments(self, topic_id: str, end_time: str | None = None) -> dict:
        query = {"sort_type": "by_create_time", "sort": "desc", "count": 30, "with_sticky": "true"}
        if end_time:
            query["end_time"] = end_time
        return self._request(f"/v2/topics/{urllib.parse.quote(topic_id)}/comments", query)

    def columns(self, group_id: str) -> list[dict]:
        data = self._request(f"/v2/groups/{urllib.parse.quote(group_id)}/columns")
        return data.get("columns") or []

    def column_topics(self, group_id: str, column_id: str, end_time: str | None = None) -> list[dict]:
        query = {"scope": "all", "count": TOPICS_PER_PAGE}
        if end_time:
            query["end_time"] = end_time
        data = self._request(
            f"/v2/groups/{urllib.parse.quote(group_id)}/columns/{urllib.parse.quote(column_id)}/topics",
            query,
        )
        return data.get("topics") or []

    def article_content(self, article_url: str) -> str:
        url = (article_url or "").strip()
        parsed = urllib.parse.urlparse(url)
        if parsed.scheme != "https" or parsed.hostname != "articles.zsxq.com":
            raise ZsxqApiError(0, "专栏文章地址不受支持，仅允许 https://articles.zsxq.com/")
        headers = {
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Accept-Language": "zh-CN",
            "User-Agent": APP_UA,
            "Referer": WEB_ORIGIN + "/",
            "authorization": self.token,
        }
        with httpx.Client(timeout=20.0, follow_redirects=False) as client:
            resp = client.get(url, headers=headers)
        if 300 <= resp.status_code < 400:
            raise ZsxqApiError(401, "专栏文章页面发生跳转，可能需重新登录知识星球")
        if resp.status_code < 200 or resp.status_code >= 300:
            raise ZsxqApiError(resp.status_code, f"专栏文章页面请求失败（HTTP {resp.status_code}）")
        text = resp.text
        if "<app-root" in text:
            raise ZsxqApiError(401, "专栏文章页面要求重新登录知识星球")
        match = re.search(
            r"<div\b[^>]*\bclass\s*=\s*[\"'][^\"']*\b(?:ql-editor|tiptap-preview)\b[^\"']*[\"'][^>]*>",
            text,
            re.IGNORECASE,
        )
        if not match:
            raise ZsxqApiError(0, "专栏文章页面未找到正文内容")
        start = match.end()
        depth = 1
        for tag in re.finditer(r"<(/?)\s*div\b[^>]*>", text[start:], re.IGNORECASE):
            if tag.group(1) == "/":
                depth -= 1
            else:
                depth += 1
            if depth == 0:
                content = text[start:start + tag.start()].strip()
                if not content:
                    raise ZsxqApiError(0, "专栏文章页面未找到正文内容")
                return content
        raise ZsxqApiError(0, "专栏文章页面未找到正文内容")

    def file_download_url(self, file_id: str) -> str:
        data = self._request(f"/v2/files/{urllib.parse.quote(file_id)}/download_url")
        url = str(data.get("download_url") or "").strip()
        if not url:
            raise ZsxqApiError(0, f"知识星球未返回附件下载地址（file_id={file_id}）")
        return url


# ---------------- rich text ----------------

_RICH_TAG = re.compile(r"<e\b([^>]*?)(?:/\s*>|>([\s\S]*?)</e\s*>)", re.IGNORECASE)
_ATTR = re.compile(r"([^\s=/>]+)(?:\s*=\s*(?:\"([^\"]*)\"|'([^']*)'|([^\s\"'=<>`]+)))?")
_ENTITY = re.compile(r"&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);", re.IGNORECASE)
_NAMED = {"amp": "&", "lt": "<", "gt": ">", "quot": '"', "apos": "'", "nbsp": " "}


def _decode_entities(text: str) -> str:
    def repl(match):
        entity = match.group(1)
        if not entity.startswith("#"):
            return _NAMED.get(entity.lower(), "&" + entity + ";")
        try:
            base = 16 if entity[1:2].lower() == "x" else 10
            code = int(entity[2:] if base == 16 else entity[1:], base)
            return chr(code) if 0 <= code <= 0x10FFFF else "&" + entity + ";"
        except ValueError:
            return "&" + entity + ";"

    return _ENTITY.sub(repl, text)


def _decode_attr(value: str | None) -> str:
    text = value or ""
    try:
        text = urllib.parse.unquote(text.replace("+", "%2B"))
    except Exception:
        pass
    return _decode_entities(text)


def _token_html(attrs_source: str, inner: str | None) -> str:
    attrs: dict[str, str] = {}
    for m in _ATTR.finditer(attrs_source or ""):
        name = m.group(1).lower()
        val = m.group(2) if m.group(2) is not None else (m.group(3) if m.group(3) is not None else m.group(4))
        attrs.setdefault(name, val or "")
    title = _decode_attr(attrs.get("title") or attrs.get("name") or attrs.get("text") or attrs.get("value"))
    body = _decode_entities(inner or "").strip()
    label = title.strip() or body
    href_raw = _decode_attr(attrs.get("href") or attrs.get("url")).strip()
    if href_raw.lower().startswith("http://") or href_raw.lower().startswith("https://"):
        href = href_raw
    elif href_raw.startswith("//"):
        href = "https:" + href_raw
    else:
        href = ""
    if href:
        return f'<a href="{html_lib.escape(href)}" target="_blank" rel="noreferrer noopener">{html_lib.escape(label or href)}</a>'
    return html_lib.escape(label) if label else ""


def rich_to_html(raw: str | None) -> str:
    if not raw:
        return ""
    out: list[str] = []
    cursor = 0
    for match in _RICH_TAG.finditer(raw):
        out.append(html_lib.escape(raw[cursor:match.start()]))
        out.append(_token_html(match.group(1), match.group(2)))
        cursor = match.end()
    rest = raw[cursor:]
    lower = rest.lower()
    unfinished = lower.rfind("<e")
    if unfinished >= 0 and (unfinished + 2 >= len(rest) or not rest[unfinished + 2].isalnum()):
        out.append(html_lib.escape(rest[:unfinished]))
        tail = rest[unfinished:]
        close = tail.find(">")
        attrs = tail[2:] if close < 0 else tail[2:close]
        inner = "" if close < 0 else tail[close + 1:]
        out.append(_token_html(attrs, inner))
    else:
        out.append(html_lib.escape(rest))
    return "".join(out).replace("\r\n", "\n").replace("\r", "\n").replace("\n", "<br/>")


def _trim(value) -> str:
    return "" if value is None else str(value).strip()


def _truncate(value: str, limit: int) -> str:
    return value if len(value) <= limit else value[:limit]


def _safe(text: str | None) -> str:
    return "" if text is None else str(text)


def _strip_html(value: str | None) -> str:
    text = re.sub(r"<[^>]*>", " ", _safe(value))
    return re.sub(r"\s+", " ", html_lib.unescape(text)).strip()


# ---------------- images / files ----------------


def _magic_type(data: bytes) -> str | None:
    if len(data) < 12:
        return None
    if data[:3] == b"\xff\xd8\xff":
        return "image/jpeg"
    if data[:4] == b"\x89PNG":
        return "image/png"
    if data[:4] == b"GIF8":
        return "image/gif"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    return None


def _image_urls_of_topic(topic: dict) -> list[str]:
    urls: list[str] = []
    for container in (
        (topic.get("talk") or {}).get("images") or [],
        (topic.get("question") or {}).get("images") or [],
        (topic.get("answer") or {}).get("images") or [],
    ):
        for image in container:
            if not isinstance(image, dict):
                continue
            url = ""
            for key in ("original", "large", "thumbnail"):
                size = image.get(key)
                if isinstance(size, dict) and str(size.get("url") or "").strip():
                    url = str(size.get("url")).strip()
                    break
            if url.startswith("https://images.zsxq.com/") and url not in urls:
                urls.append(url)
            if len(urls) >= 30:
                return urls
    return urls


def existing_image_key(settings, url: str) -> str | None:
    """仅查询网盘已存在的图片 key，不发网络请求/不下载。"""
    if not url or not url.startswith("https://images.zsxq.com/"):
        return None
    digest = hashlib.sha1(url.encode("utf-8")).hexdigest()
    prefix = image_prefix(settings)
    for ext in ("jpg", "png", "webp", "gif"):
        key = f"{prefix}{digest}.{ext}"
        if zsxq_netdisk.image_exists_in_netdisk(settings, key):
            return key
    return None


def store_image(settings, url: str, deadline: float | None = None) -> str | None:
    if not url or not url.startswith("https://images.zsxq.com/"):
        return None
    if _deadline_reached(deadline):
        return None
    existing = existing_image_key(settings, url)
    if existing:
        return existing
    digest = hashlib.sha1(url.encode("utf-8")).hexdigest()
    prefix = image_prefix(settings)
    try:
        with httpx.Client(follow_redirects=True, timeout=httpx.Timeout(30.0, connect=10.0)) as client:
            resp = client.get(
                url,
                headers={
                    "Referer": WEB_ORIGIN + "/",
                    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36",
                },
            )
        if resp.status_code < 200 or resp.status_code >= 300:
            return None
        data = resp.content
        if not data or len(data) > 25 * 1024 * 1024:
            return None
        if len(data) == 1734 and hashlib.sha1(data).hexdigest() == "46a1f8916c2500691001b7441710d9771e40c024":
            return None
        content_type = _magic_type(data)
        if not content_type:
            return None
        ext = {"image/png": "png", "image/webp": "webp", "image/gif": "gif"}.get(content_type, "jpg")
        key = f"{prefix}{digest}.{ext}"
        object_storage.save_object(settings, key, data)
        zsxq_netdisk.mark_netdisk_image(settings, key)
        return key
    except Exception:
        return None


def store_topic_images(
    settings, topic_id: str, topic: dict, deadline: float | None = None
) -> tuple[list[str], bool]:
    urls = _image_urls_of_topic(topic)
    keys: list[str] = []
    for url in urls:
        if _deadline_reached(deadline):
            break
        key = store_image(settings, url, deadline=deadline)
        if key:
            keys.append(key)
    return keys, len(keys) >= len(urls)


def parse_keys(raw: str | None) -> list[str]:
    if not raw:
        return []
    try:
        data = json.loads(raw)
    except ValueError:
        return []
    if not isinstance(data, list):
        return []
    return [str(item).strip() for item in data if item and str(item).strip()]


def image_content_type(data: bytes, key: str) -> str:
    by_magic = _magic_type(data)
    if by_magic:
        return by_magic
    lower = (key or "").lower()
    if lower.endswith(".png"):
        return "image/png"
    if lower.endswith(".webp"):
        return "image/webp"
    if lower.endswith(".gif"):
        return "image/gif"
    return "image/jpeg"


def guess_content_type(name: str | None) -> str:
    lower = (name or "").lower()
    ext = lower.rsplit(".", 1)[-1] if "." in lower else ""
    mapping = {
        "pdf": "application/pdf",
        "zip": "application/zip",
        "rar": "application/vnd.rar",
        "7z": "application/x-7z-compressed",
        "doc": "application/msword",
        "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xls": "application/vnd.ms-excel",
        "xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "ppt": "application/vnd.ms-powerpoint",
        "pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "txt": "text/plain;charset=UTF-8",
        "log": "text/plain;charset=UTF-8",
        "md": "text/markdown;charset=UTF-8",
        "csv": "text/csv;charset=UTF-8",
        "json": "application/json",
        "epub": "application/epub+zip",
        "mp3": "audio/mpeg",
        "m4a": "audio/mp4",
        "mp4": "video/mp4",
        "jpg": "image/jpeg",
        "jpeg": "image/jpeg",
        "png": "image/png",
        "gif": "image/gif",
        "webp": "image/webp",
    }
    if ext in mapping:
        return mapping[ext]
    return mimetypes.guess_type(name or "")[0] or "application/octet-stream"


def safe_file_name(name: str | None, fallback: str | None = None) -> str:
    value = _trim(name).replace("\\", "_").replace("/", "_")
    value = re.sub(r"[\x00-\x1f\"<>|:*?]", "_", value).strip()
    if not value:
        value = _trim(fallback)
    return value or "attachment"


def _truncate_name(name: str) -> str:
    if len(name) <= 100:
        return name
    dot = name.rfind(".")
    ext = name[dot:] if 0 < dot and len(name) - dot <= 12 else ""
    return name[: max(1, 100 - len(ext))] + ext


def sync_files_from_talk(db, topic_id: str, group_id: str, talk: dict | None) -> int:
    if not talk:
        return 0
    files = talk.get("files") or []
    saved = 0
    seen: set[str] = set()
    for remote in files:
        if not isinstance(remote, dict):
            continue
        file_id = _trim(remote.get("file_id"))
        if not file_id or file_id in seen:
            continue
        seen.add(file_id)
        if len(seen) > 100:
            break
        row = db.execute(select(ZsxqFile).where(ZsxqFile.file_id == file_id)).scalars().first()
        if row is None:
            row = ZsxqFile(id=uuid7(), file_id=file_id, topic_id=topic_id, group_id=group_id, fail_count=0, create_time=now())
        row.name = _trim(remote.get("name")) or None
        if remote.get("size") is not None:
            row.file_size = remote.get("size")
        row.source_create_time = _trim(remote.get("create_time")) or None
        if not row.content_type:
            row.content_type = guess_content_type(row.name)
        row.update_time = now()
        db.add(row)
        db.flush()
        saved += 1
    return saved


def ensure_file_stored(db, settings, config: Any, file: ZsxqFile) -> ZsxqFile:
    if file is None:
        raise BusinessException("附件不存在")
    if file.s3_key and object_storage.object_exists(settings, file.s3_key):
        return file
    with DOWNLOAD_LOCKS_LOCK:
        lock = DOWNLOAD_LOCKS.setdefault(file.file_id or "", threading.Lock())
    with lock:
        if file.s3_key and object_storage.object_exists(settings, file.s3_key):
            return file
        cookie = (config.get_string("zsxq.cookie") or "").strip()
        if not cookie:
            raise BusinessException("未配置知识星球 Cookie，无法下载附件")
        client = ZsxqApiClient(cookie)
        url = client.file_download_url(file.file_id or "")
        parsed = urllib.parse.urlparse(url)
        host = (parsed.hostname or "").lower()
        if parsed.scheme != "https" or not (host == "zsxq.com" or host.endswith(".zsxq.com")):
            raise BusinessException(f"知识星球附件地址不在受信域名内：{host}")
        try:
            with httpx.Client(follow_redirects=True, timeout=httpx.Timeout(60.0, connect=15.0)) as http:
                resp = http.get(
                    url,
                    headers={
                        "Referer": WEB_ORIGIN + "/",
                        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/152.0 Safari/537.36",
                    },
                )
            if resp.status_code < 200 or resp.status_code >= 300:
                raise BusinessException(f"知识星球附件下载失败（HTTP {resp.status_code}）")
            data = resp.content
            if not data:
                raise BusinessException("知识星球附件内容为空")
            object_key = file_prefix(settings) + (file.file_id or "") + "_" + _truncate_name(safe_file_name(file.name, file.file_id))
            object_storage.save_object(settings, object_key, data)
            file.s3_key = object_key
            file.content_type = guess_content_type(file.name)
            file.file_size = len(data)
            file.fail_count = 0
            file.update_time = now()
            db.add(file)
            db.flush()
            return file
        except BusinessException:
            file.fail_count = (file.fail_count or 0) + 1
            db.add(file)
            db.flush()
            raise
        except Exception as exc:
            file.fail_count = (file.fail_count or 0) + 1
            db.add(file)
            db.flush()
            raise BusinessException(f"知识星球附件下载失败：{exc}") from exc


# ---------------- sync service ----------------


class SyncContext:
    def __init__(self, settings, config: Any, logger):
        self.settings = settings
        self.config = config
        self.logger = logger
        self.requests = 0
        self.changed_groups: set[str] = set()
        self.cookie = zsxq_netdisk.resolve_cookie(settings, config)
        self.head_pages = max(1, min(config.get("zsxq.head-pages") or 2, 10))
        self.page_pause = max(1, min(config.get("zsxq.page-pause-seconds") or 8, 120))
        self.topic_pause = max(1, min(config.get("zsxq.topic-pause-seconds") or 3, 60))
        self.client = ZsxqApiClient(
            self.cookie,
            retry_count=config.get("zsxq.risk-retry-count") or 3,
            retry_pause_ms=(config.get("zsxq.risk-retry-pause-seconds") or 3) * 1000,
            logger=logger,
        )

    def pause(self, seconds: int) -> None:
        time.sleep(seconds + random.random() * 0.2)

    def log_info(self, message: str) -> None:
        self.requests += 1
        try:
            self.logger.info(message)
        except Exception:
            pass


def _state_get(db, key: str) -> int | None:
    row = db.get(ZsxqJobState, key)
    return None if row is None else row.long_value


def _state_set(db, key: str, value: int) -> None:
    row = db.get(ZsxqJobState, key)
    if row is None:
        row = ZsxqJobState(state_key=key)
        db.add(row)
    row.long_value = value
    db.flush()


def _cooldown_message(db) -> str | None:
    until = _state_get(db, "risk_until")
    now_ms = int(time.time() * 1000)
    if until is None or until <= now_ms:
        return None
    minutes = max(1, (until - now_ms + 59999) // 60000)
    return f"知识星球风控冷却中，本轮跳过（约 {minutes} 分钟后重试）"


def _enter_cooldown(db, config: Any, logger, exc: ZsxqApiError) -> str:
    base = config.get("zsxq.risk-cooldown-minutes") or 240
    strikes = min((_state_get(db, "risk_strikes") or 0) + 1, 4)
    minutes = min(base * (2 ** (strikes - 1)), 720)
    _state_set(db, "risk_strikes", strikes)
    _state_set(db, "risk_until", int(time.time() * 1000) + minutes * 60000)
    message = f"触发知识星球风控（code={exc.code}，返回={exc.message}），本轮中止；冷却 {minutes} 分钟后再试（连续第 {strikes} 次）"
    try:
        logger.warning(message)
    except Exception:
        pass
    return message


TOPIC_DELETED_CODES = (404, 1001, 1003)


def _is_topic_deleted_error(exc: ZsxqApiError) -> bool:
    if exc.code in TOPIC_DELETED_CODES:
        return True
    message = str(exc.message or "")
    return ("话题" in message or "主题" in message or "帖子" in message) and (
        "删除" in message or "不存在" in message
    )


def _set_topic_deleted(row: ZsxqTopic, deleted: bool, *, now_ms: int | None = None) -> None:
    ts = int(time.time() * 1000) if now_ms is None else int(now_ms)
    row.deleted = bool(deleted)
    row.deleted_at = ts if deleted else None
    row.delete_checked_at = ts
    row.update_time = now()


def _topic_author(topic: dict) -> str:
    q = topic.get("question") or {}
    owner = q.get("owner") or {}
    if _trim(owner.get("name")):
        return _trim(owner.get("name"))
    talk = topic.get("talk") or {}
    owner = talk.get("owner") or {}
    if _trim(owner.get("name")):
        return _trim(owner.get("name"))
    return _trim((topic.get("owner") or {}).get("name"))


def _topic_author_id(topic: dict) -> str:
    q = topic.get("question") or {}
    owner = q.get("owner") or {}
    if _trim(owner.get("user_id")):
        return normalize_id(owner.get("user_id"))
    talk = topic.get("talk") or {}
    owner = talk.get("owner") or {}
    if _trim(owner.get("user_id")):
        return normalize_id(owner.get("user_id"))
    return normalize_id((topic.get("owner") or {}).get("user_id"))


def _article_of(topic: dict) -> dict | None:
    if isinstance(topic.get("article"), dict):
        return topic.get("article")
    talk = topic.get("talk") or {}
    return talk.get("article") if isinstance(talk.get("article"), dict) else None


def _article_title(topic: dict) -> str:
    article = _article_of(topic) or {}
    return _trim(article.get("title")) or _trim(topic.get("title"))


def _article_url(topic: dict) -> str:
    article = _article_of(topic) or {}
    url = _trim(article.get("article_url")) or _trim(article.get("inline_article_url"))
    if not url:
        return ""
    if url.startswith("//"):
        return "https:" + url
    if url.startswith("articles.zsxq.com") or url.startswith("file.zsxq.com"):
        return "https://" + url
    return url


def _article_content(topic: dict) -> str:
    article = _article_of(topic) or {}
    content = _trim(article.get("content")) or _trim(article.get("article_content"))
    if content:
        return content
    return _trim(topic.get("content"))


def _talk_text(topic: dict) -> str:
    return _trim((topic.get("talk") or {}).get("text"))


def _talk_article_content(topic: dict) -> str:
    talk = topic.get("talk") or {}
    parts: list[str] = []
    text = _trim(talk.get("text"))
    if text:
        parts.append(rich_to_html(text))
    count = 0
    for image in talk.get("images") or []:
        if count >= 20:
            break
        url = ""
        for key in ("original", "large", "thumbnail"):
            size = image.get(key) if isinstance(image, dict) else None
            if isinstance(size, dict) and _trim(size.get("url")):
                url = _trim(size.get("url"))
                break
        if url.startswith("https://images.zsxq.com/"):
            parts.append(f'<p><img src="{html_lib.escape(url)}" loading="lazy" referrerpolicy="no-referrer"/></p>')
            count += 1
    return "".join(parts)


def _topic_digest(topic: dict) -> str:
    talk_text = _trim((topic.get("talk") or {}).get("text"))
    if talk_text:
        return _truncate(talk_text, 1900)
    if str(topic.get("type") or "").lower() == "q&a":
        qa = _trim((topic.get("question") or {}).get("text"))
        ans = _trim((topic.get("answer") or {}).get("text"))
        combined = "\n".join(part for part in (qa, ans) if part)
        if combined:
            return _truncate(combined, 1900)
    title = _article_title(topic)
    article = _article_of(topic) or {}
    body = _trim(article.get("summary")) or _strip_html(_article_content(topic) or topic.get("content"))
    if title or body:
        return _truncate(f"{title}\n{body}".strip(), 1900)
    return ""


def _column_article_title(topic: dict) -> str:
    title = _article_title(topic)
    text = _talk_text(topic)
    if not text:
        return title
    truncated = title.endswith("...") or title.endswith("…")
    if title and not truncated:
        return title
    first = re.split(r"[\r\n]+", text, maxsplit=1)[0].strip()
    if not first or len(first) > 40:
        return title
    return first


def _column_article_content(topic: dict) -> str:
    content = _article_content(topic)
    return content if content else _talk_article_content(topic)


def upsert_topic(db, ctx: SyncContext, group_id: str, topic_id: str, remote: dict, column_id: str | None = None) -> ZsxqTopic:
    row = db.execute(select(ZsxqTopic).where(ZsxqTopic.topic_id == topic_id)).scalars().first()
    image_keys, images_complete = store_topic_images(ctx.settings, topic_id, remote)
    image_json = json.dumps(image_keys, ensure_ascii=False)
    cover = "" if not image_keys else image_keys[0]
    if not cover:
        for container in (
            (remote.get("talk") or {}).get("images") or [],
            (remote.get("question") or {}).get("images") or [],
            (remote.get("answer") or {}).get("images") or [],
        ):
            if container and isinstance(container[0], dict):
                for k in ("large", "original", "thumbnail"):
                    size = container[0].get(k)
                    if isinstance(size, dict) and _trim(size.get("url")):
                        cover = _trim(size.get("url"))
                        break
            if cover:
                break
    article_content = _column_article_content(remote)
    title = _column_article_title(remote)
    author = _topic_author(remote)
    author_id = _topic_author_id(remote)
    topic_type = _trim(remote.get("type"))
    is_qa = topic_type.lower() == "q&a"
    question = remote.get("question") or {}
    answer = remote.get("answer") or {}
    questionee = question.get("questionee") or remote.get("questionee") or {}
    answer_owner = answer.get("owner") or {}

    if row is None:
        row = ZsxqTopic(
            id=uuid7(),
            topic_id=topic_id,
            group_id=group_id,
            visible=True,
            create_time=now(),
        )
        db.add(row)
    row.topic_uid = _trim(remote.get("topic_uid")) or row.topic_uid
    row.column_id = column_id if column_id is not None else row.column_id
    row.digest = _topic_digest(remote)
    row.comment_count = int(remote.get("comments_count") or 0)
    row.likes_count = int(remote.get("likes_count") or 0)
    row.source_create_time = _trim(remote.get("create_time"))
    row.images = image_json
    row.cover = cover or row.cover
    if images_complete:
        row.image_synced_at = int(time.time() * 1000)
        row.image_fail_count = 0
    else:
        row.image_fail_count = 1
    row.article_title = title or None
    row.article_url = _article_url(remote) or None
    if article_content:
        row.article_content = article_content
        row.article_synced_at = int(time.time() * 1000)
    if author:
        row.author = author
    if author_id:
        row.author_id = author_id
    row.type = topic_type or row.type
    if is_qa:
        row.answered = remote.get("answered")
        row.questionee = _trim(questionee.get("name")) or row.questionee
        row.questionee_id = normalize_id(questionee.get("user_id")) or row.questionee_id
        row.question_text = _trim(question.get("text")) or row.question_text
        row.answer_owner = _trim(answer_owner.get("name")) or row.answer_owner
        row.answer_owner_id = normalize_id(answer_owner.get("user_id")) or row.answer_owner_id
        row.answer_text = _trim(answer.get("text")) or row.answer_text
    elif topic_type:
        row.answered = None
    if remote.get("digested") is not None:
        row.digested = bool(remote.get("digested"))
    row.last_comment_time = _trim(remote.get("last_comment_time")) or row.last_comment_time
    if not row.last_comment_time:
        row.last_comment_time = row.source_create_time
    row.deleted = False
    row.deleted_at = None
    row.update_time = now()
    db.add(row)
    db.flush()
    if remote.get("talk") is not None:
        sync_files_from_talk(db, topic_id, group_id, remote.get("talk"))
        row.file_synced_at = int(time.time() * 1000)
        row.file_fail_count = 0
    if group_id:
        ctx.changed_groups.add(group_id)
    return row


def _save_comment(db, settings, group_id: str, topic_id: str, comment: dict, parent_id: str | None = None) -> int:
    comment_id = _trim(comment.get("comment_id"))
    if not comment_id:
        return 0
    row = db.execute(select(ZsxqComment).where(ZsxqComment.comment_id == comment_id)).scalars().first()
    owner = comment.get("owner") or {}
    images = []
    for image in comment.get("images") or []:
        if not isinstance(image, dict):
            continue
        url = ""
        for k in ("original", "large", "thumbnail"):
            size = image.get(k)
            if isinstance(size, dict) and _trim(size.get("url")):
                url = _trim(size.get("url"))
                break
        if url:
            key = store_image(settings, url)
            if key:
                images.append(key)
    created = 0
    if row is None:
        row = ZsxqComment(
            id=uuid7(),
            comment_id=comment_id,
            topic_id=topic_id,
            group_id=group_id,
            parent_comment_id=parent_id or _trim(comment.get("parent_comment_id")) or None,
            author=_trim(owner.get("name")) or None,
            reply_to=_trim((comment.get("repliee") or {}).get("name")) or None,
            text=_trim(comment.get("text")) or None,
            images=json.dumps(images, ensure_ascii=False),
            source_create_time=_trim(comment.get("create_time")) or None,
            create_time=now(),
            update_time=now(),
        )
        db.add(row)
        created = 1
    else:
        row.author = _trim(owner.get("name")) or row.author
        row.text = _trim(comment.get("text")) or row.text
        row.reply_to = _trim((comment.get("repliee") or {}).get("name")) or row.reply_to
        row.update_time = now()
    for child in comment.get("replied_comments") or []:
        if isinstance(child, dict):
            created += _save_comment(db, settings, group_id, topic_id, child, comment_id)
    return created


def _min_comment_time(items: list[dict]) -> str:
    times: list[str] = []

    def walk(comment: dict) -> None:
        if not isinstance(comment, dict):
            return
        value = _trim(comment.get("create_time"))
        if value:
            times.append(value)
        for child in comment.get("replied_comments") or []:
            if isinstance(child, dict):
                walk(child)

    for item in items:
        walk(item)
    return min(times) if times else ""


def fetch_comments(
    db, ctx: SyncContext, group_id: str, topic_id: str, deadline: float | None = None
) -> int:
    added = 0
    end_time: str | None = None
    complete = True
    for page in range(30):
        if _deadline_reached(deadline):
            complete = False
            break
        data = ctx.client.comments(topic_id, end_time)
        items = list(data.get("comments") or []) + list(data.get("sticky_comments") or [])
        if not items:
            break
        page_added = 0
        for comment in items:
            if isinstance(comment, dict):
                page_added += _save_comment(db, ctx.settings, group_id, topic_id, comment)
        added += page_added
        if page_added <= 0 or page + 1 >= 30:
            break
        min_time = _min_comment_time(items)
        if not min_time or min_time == end_time:
            break
        end_time = min_time
        ctx.pause(1)
    row = db.execute(select(ZsxqTopic).where(ZsxqTopic.topic_id == topic_id)).scalars().first()
    if row is not None and complete:
        row.comment_synced_at = int(time.time() * 1000)
        group = db.get(ZsxqGroup, group_id)
        owner_name = group.owner if group else None
        has_owner = False
        if owner_name:
            comments = db.execute(select(ZsxqComment).where(ZsxqComment.topic_id == topic_id)).scalars().all()
            has_owner = any(c.author == owner_name for c in comments)
        row.has_owner_comment = has_owner
    if added > 0 and group_id:
        ctx.changed_groups.add(group_id)
    db.flush()
    return added


def upsert_group(db, group_id: str, remote: dict) -> bool:
    row = db.get(ZsxqGroup, group_id)
    owner = remote.get("owner") or {}
    owner_id = normalize_id(owner.get("user_id")) or None
    owner_name = _trim(owner.get("name")) or None
    old_owner = row.owner if row else None
    old_name = row.name if row else None
    if row is None:
        row = ZsxqGroup(
            id=group_id,
            name=_trim(remote.get("name")) or group_id,
            owner_id=owner_id,
            owner=owner_name,
            enabled=True,
            create_time=now(),
            update_time=now(),
        )
        db.add(row)
    else:
        row.name = _trim(remote.get("name")) or row.name
        row.owner_id = owner_id or row.owner_id
        row.owner = owner_name or row.owner
        row.update_time = now()
    db.flush()
    if owner_name and owner_name != old_owner:
        topics = db.execute(select(ZsxqTopic).where(ZsxqTopic.group_id == group_id)).scalars().all()
        comments = db.execute(select(ZsxqComment).where(ZsxqComment.group_id == group_id)).scalars().all()
        by_topic: dict[str, bool] = {}
        for c in comments:
            if c.author == owner_name:
                by_topic[c.topic_id] = True
        for topic in topics:
            topic.has_owner_comment = bool(by_topic.get(topic.topic_id))
        db.flush()
    return bool(old_name and old_name != row.name)


def _active_group_ids(db, remote_groups: list[dict]) -> list[str]:
    ids: list[str] = []
    for group in remote_groups:
        gid = _trim(str(group.get("group_id")))
        if gid:
            ids.append(gid)
    existing = [g for g in db.execute(select(ZsxqGroup)).scalars().all() if g.enabled is not False]
    existing_ids = [g.id for g in existing]
    if existing_ids:
        return [gid for gid in existing_ids]
    return ids


def _sync_columns(ctx: SyncContext, db, group_ids: list[str], logger, deadline: float | None = None) -> str:
    columns_done = topics_added = 0
    for gid in group_ids:
        if _deadline_reached(deadline):
            break
        try:
            columns = ctx.client.columns(gid)
        except ZsxqApiError:
            raise
        for c in columns:
            if _deadline_reached(deadline):
                break
            cid = _trim(str(c.get("column_id")))
            if not cid:
                continue
            stats = c.get("statistics") or {}
            row = db.execute(select(ZsxqColumn).where(ZsxqColumn.column_id == cid)).scalars().first()
            if row is None:
                row = ZsxqColumn(id=uuid7(), column_id=cid, group_id=gid, create_time=now())
                db.add(row)
            row.group_id = gid
            row.name = _trim(c.get("name"))[:512] or row.name
            row.description = _trim(c.get("description"))[:2048] or row.description
            row.cover_url = _trim(c.get("cover_url"))[:2048] or row.cover_url
            row.topics_count = stats.get("topics_count") if isinstance(stats, dict) else c.get("topics_count")
            row.last_sync_at = int(time.time() * 1000)
            row.update_time = now()
            db.flush()
            db.commit()
            columns_done += 1
            try:
                remote_topics = ctx.client.column_topics(gid, cid)
            except ZsxqApiError:
                raise
            for t in remote_topics:
                tid = normalize_id(t.get("topic_id"))
                if not tid:
                    continue
                exists = db.execute(select(ZsxqTopic).where(ZsxqTopic.topic_id == tid)).scalars().first()
                upsert_topic(db, ctx, gid, tid, t, cid)
                db.commit()
                if exists is None:
                    topics_added += 1
                if exists is None and int(t.get("comments_count") or 0) > 0:
                    fetch_comments(db, ctx, gid, tid)
                    db.commit()
            ctx.pause(1)
        ctx.pause(ctx.page_pause)
    return f"专栏同步：{columns_done} 个专栏，新话题 {topics_added} 条"


def sync_topics(ctx: SyncContext, db, group_ids: list[str], logger) -> str:
    topics = comments = skipped = 0
    for gid in group_ids:
        end_time = ""
        inserted_head: set[str] = set()
        for _ in range(ctx.head_pages):
            ctx.pause(ctx.page_pause)
            try:
                items = ctx.client.topics(gid, end_time or None)
            except ZsxqApiError as exc:
                if exc.code in (1059, 40001):
                    raise
                break
            if not items:
                break
            existing_page = 0
            for t in items:
                tid = normalize_id(t.get("topic_id"))
                if not tid:
                    continue
                create_time = _trim(t.get("create_time"))
                if create_time:
                    end_time = create_time
                existing = db.execute(select(ZsxqTopic).where(ZsxqTopic.topic_id == tid)).scalars().first()
                if existing is not None:
                    skipped += 1
                    if tid not in inserted_head:
                        existing_page += 1
                    if existing.visible is False:
                        continue
                    changed = False
                    if existing.deleted:
                        existing.deleted = False
                        existing.deleted_at = None
                        existing.delete_checked_at = int(time.time() * 1000)
                        changed = True
                    if existing.author in (None, "") or existing.author_id in (None, ""):
                        existing.author = existing.author or _topic_author(t) or None
                        existing.author_id = existing.author_id or _topic_author_id(t) or None
                        changed = True
                    if changed:
                        existing.update_time = now()
                        ctx.changed_groups.add(gid)
                        db.commit()
                    if int(t.get("comments_count") or 0) > int(existing.comment_count or 0):
                        try:
                            comments += fetch_comments(db, ctx, gid, tid)
                            existing.comment_count = int(t.get("comments_count") or 0)
                            db.commit()
                        except ZsxqApiError as exc:
                            if exc.code in (1059, 40001):
                                raise
                    continue
                ctx.pause(ctx.topic_pause)
                upsert_topic(db, ctx, gid, tid, t)
                db.commit()
                topics += 1
                inserted_head.add(tid)
                if int(t.get("comments_count") or 0) > 0:
                    try:
                        comments += fetch_comments(db, ctx, gid, tid)
                        db.commit()
                    except ZsxqApiError as exc:
                        if exc.code in (1059, 40001):
                            raise
            if existing_page > 0 or len(items) < TOPICS_PER_PAGE:
                break
        state = db.get(ZsxqSyncState, gid)
        if state is None:
            db.add(ZsxqSyncState(group_id=gid, cursor_value=end_time, last_sync_at=int(time.time() * 1000)))
        db.flush()
        db.commit()
    return f"话题同步：{len(group_ids)} 个星球，新话题 {topics} 条，评论 {comments} 条，跳过已存在 {skipped} 条"


def check_deleted_topics(ctx: SyncContext, db, group_ids: list[str], logger) -> str:
    limit = max(0, min(int(ctx.config.get("zsxq.delete-check-batch") or 0), 50))
    if limit <= 0:
        return "删除检测关闭"
    if not group_ids:
        return "删除检测：0 条"
    rows = (
        db.execute(
            select(ZsxqTopic)
            .where(ZsxqTopic.group_id.in_(group_ids))
            .where(ZsxqTopic.visible.is_not(False))
            .where(or_(ZsxqTopic.deleted.is_(None), ZsxqTopic.deleted.is_not(True)))
            .order_by(
                ZsxqTopic.delete_checked_at.is_not(None),
                ZsxqTopic.delete_checked_at.asc(),
                ZsxqTopic.source_create_time.desc(),
            )
            .limit(limit)
        )
        .scalars()
        .all()
    )
    checked = marked = restored = 0
    for row in rows:
        tid = _trim(row.topic_id)
        if not tid:
            continue
        ts = int(time.time() * 1000)
        try:
            detail = ctx.client.topic_detail(tid)
        except ZsxqApiError as exc:
            if exc.code in (1059, 40001, 429):
                raise
            checked += 1
            if _is_topic_deleted_error(exc):
                if not row.deleted:
                    _set_topic_deleted(row, True, now_ms=ts)
                    marked += 1
                else:
                    row.delete_checked_at = ts
                if row.group_id:
                    ctx.changed_groups.add(row.group_id)
            else:
                row.delete_checked_at = ts
            ctx.pause(1)
            continue
        checked += 1
        if not detail:
            if not row.deleted:
                _set_topic_deleted(row, True, now_ms=ts)
                marked += 1
            else:
                row.delete_checked_at = ts
            if row.group_id:
                ctx.changed_groups.add(row.group_id)
        elif row.deleted:
            _set_topic_deleted(row, False, now_ms=ts)
            restored += 1
            if row.group_id:
                ctx.changed_groups.add(row.group_id)
        else:
            row.delete_checked_at = ts
        ctx.pause(1)
    db.flush()
    extra = f"，恢复 {restored} 条" if restored else ""
    return f"删除检测：检查 {checked} 条，标记已删除 {marked} 条{extra}"


def backfill_topics(ctx: SyncContext, db, group_ids: list[str], logger, deadline: float | None = None) -> str:
    topics = comments = skipped = 0
    for gid in group_ids:
        if _deadline_reached(deadline):
            break
        state = db.get(ZsxqSyncState, gid)
        end = state.cursor_value if state else ""
        while True:
            if _deadline_reached(deadline):
                break
            ctx.pause(ctx.page_pause)
            try:
                items = ctx.client.topics(gid, end or None)
            except ZsxqApiError as exc:
                if exc.code in (1059, 40001):
                    raise
                break
            if not items:
                break
            before = end
            reached_budget = False
            for t in items:
                if _deadline_reached(deadline):
                    reached_budget = True
                    break
                tid = normalize_id(t.get("topic_id"))
                if not tid:
                    continue
                create_time = _trim(t.get("create_time"))
                if create_time:
                    end = create_time
                existing = db.execute(select(ZsxqTopic).where(ZsxqTopic.topic_id == tid)).scalars().first()
                if existing is not None:
                    skipped += 1
                    if existing.visible is False:
                        continue
                    changed = False
                    if existing.deleted:
                        existing.deleted = False
                        existing.deleted_at = None
                        existing.delete_checked_at = int(time.time() * 1000)
                        changed = True
                    if existing.author in (None, "") or existing.author_id in (None, ""):
                        existing.author = existing.author or _topic_author(t) or None
                        existing.author_id = existing.author_id or _topic_author_id(t) or None
                        changed = True
                    if changed:
                        existing.update_time = now()
                        ctx.changed_groups.add(gid)
                        db.commit()
                    continue
                ctx.pause(ctx.topic_pause)
                upsert_topic(db, ctx, gid, tid, t)
                db.commit()
                topics += 1
                if int(t.get("comments_count") or 0) > 0:
                    try:
                        comments += fetch_comments(db, ctx, gid, tid, deadline=deadline)
                        db.commit()
                    except ZsxqApiError as exc:
                        if exc.code in (1059, 40001):
                            raise
            if reached_budget:
                break
            if state is None:
                state = ZsxqSyncState(group_id=gid, cursor_value=end, last_sync_at=int(time.time() * 1000))
                db.add(state)
            else:
                state.cursor_value = end
                state.last_sync_at = int(time.time() * 1000)
            db.flush()
            db.commit()
            if len(items) < TOPICS_PER_PAGE or not end or end == before:
                break
    return f"历史话题回填：{len(group_ids)} 个星球，新话题 {topics} 条，评论 {comments} 条，跳过已存在 {skipped} 条"


def backfill_comments(ctx: SyncContext, db, logger, deadline: float | None = None) -> str:
    limit = max(0, min(int(ctx.config.get("zsxq.comment-backfill-batch", 10) or 0), 200))
    if limit <= 0:
        return "评论回填关闭"
    rows = (
        db.execute(
            select(ZsxqTopic)
            .where(ZsxqTopic.visible.is_not(False))
            .where(or_(ZsxqTopic.deleted.is_(None), ZsxqTopic.deleted.is_not(True)))
            .order_by(ZsxqTopic.source_create_time.desc())
        )
        .scalars()
        .all()
    )
    candidates = [r for r in rows if r.comment_synced_at is None or (r.comment_count or 0) > 0 and r.comment_synced_at is None]
    if not candidates:
        candidates = rows[:limit]
    total = 0
    processed = 0
    for row in candidates[:limit]:
        if _deadline_reached(deadline):
            break
        try:
            total += fetch_comments(db, ctx, row.group_id or "", row.topic_id or "", deadline=deadline)
            db.commit()
            processed += 1
            ctx.pause(1)
        except ZsxqApiError as exc:
            if exc.code in (1059, 40001):
                raise
    return f"评论回填：处理 {processed} 条，新增评论 {total} 条"


def backfill_images_files(ctx: SyncContext, db, logger, deadline: float | None = None) -> str:
    images_done = files_done = 0
    rows = (
        db.execute(
            select(ZsxqTopic)
            .where(ZsxqTopic.visible.is_not(False))
            .where(or_(ZsxqTopic.deleted.is_(None), ZsxqTopic.deleted.is_not(True)))
        )
        .scalars()
        .all()
    )
    limit = max(0, min(int(ctx.config.get("zsxq.image-backfill-batch") or 10), 500))
    for row in rows:
        if images_done >= limit or _deadline_reached(deadline):
            break
        if row.image_synced_at is not None or not row.topic_id:
            continue
        try:
            detail = ctx.client.topic_detail(row.topic_id)
        except ZsxqApiError as exc:
            if exc.code in (1059, 40001):
                raise
            continue
        if detail:
            keys, complete = store_topic_images(ctx.settings, row.topic_id, detail, deadline=deadline)
            if _deadline_reached(deadline) and not complete:
                break
            row.images = json.dumps(keys, ensure_ascii=False)
            if keys:
                row.cover = keys[0]
            if complete:
                row.image_synced_at = int(time.time() * 1000)
                row.image_fail_count = 0
            else:
                row.image_fail_count = (row.image_fail_count or 0) + 1
            if row.group_id:
                ctx.changed_groups.add(row.group_id)
            db.flush()
            db.commit()
            images_done += 1
        ctx.pause(1)
    file_limit = max(0, min(int(ctx.config.get("zsxq.file-backfill-batch") or 20), 500))
    pending = db.execute(
        select(ZsxqFile).where((ZsxqFile.s3_key.is_(None)) | (ZsxqFile.s3_key == ""))
    ).scalars().all()
    for file in pending[:file_limit]:
        if _deadline_reached(deadline):
            break
        try:
            ensure_file_stored(db, ctx.settings, ctx.config, file)
            files_done += 1
        except Exception:
            pass
        db.commit()
    return f"图片回填 {images_done} 条，附件预下载 {files_done} 个"


def sync_all(settings, session_factory, logger) -> str:
    if not RUN_LOCK.acquire(blocking=False):
        return "__SKIP__:知识星球同步跳过（另一轮同步正在执行）"
    try:
        with session_factory() as db:
            config = settings
            if not zsxq_netdisk.resolve_cookie(settings, config):
                return "__SKIP__:未配置知识星球 Cookie，跳过"
            cooling = _cooldown_message(db)
            if cooling:
                return f"__SKIP__:{cooling}"
            try:
                ctx = SyncContext(settings, config, logger)
            except ZsxqApiError as exc:
                return f"__SKIP__:知识星球 Cookie 校验失败（code={exc.code}）：{exc.message}"
            try:
                remote_groups = ctx.client.groups()
            except ZsxqApiError as exc:
                if exc.code == 1059:
                    return _enter_cooldown(db, config, logger, exc)
                return f"知识星球 Cookie 校验失败（code={exc.code}）：{exc.message}"
            for group in remote_groups:
                gid = _trim(str(group.get("group_id")))
                if gid and upsert_group(db, gid, group):
                    ctx.changed_groups.add(gid)
            db.flush()
            db.commit()
            group_ids = _active_group_ids(db, remote_groups)
            try:
                parts = [
                    sync_topics(ctx, db, group_ids, logger),
                    check_deleted_topics(ctx, db, group_ids, logger),
                ]
                last_ok = _state_get(db, "columns_last_ok") or 0
                interval = (config.get("zsxq.column-sync-interval-hours") or 24) * 3600000
                if int(time.time() * 1000) - last_ok >= interval:
                    parts.append(_sync_columns(ctx, db, group_ids, logger))
                    _state_set(db, "columns_last_ok", int(time.time() * 1000))
                _state_set(db, "risk_strikes", 0)
                db.commit()
                message = "；".join(parts) + f"（本轮接口 {ctx.requests} 次）"
                exported = zsxq_netdisk.export_topics(
                    settings,
                    db,
                    group_ids=sorted(ctx.changed_groups),
                    message=message,
                    sync_at=int(time.time() * 1000),
                    logger=logger,
                )
                if exported.get("error"):
                    message += f"；网盘数据同步失败：{exported['error']}"
                elif exported.get("groups"):
                    message += f"；网盘数据：{exported.get('topics', 0)} 条话题"
                return message
            except ZsxqApiError as exc:
                if exc.code in (1059, 40001, 429):
                    db.rollback()
                    return _enter_cooldown(db, config, logger, exc)
                db.rollback()
                return f"知识星球同步失败（code={exc.code}）：{exc.message}"
    finally:
        RUN_LOCK.release()


def backfill_all(settings, session_factory, logger) -> str:
    if not RUN_LOCK.acquire(blocking=False):
        return "__SKIP__:知识星球同步跳过（另一轮同步正在执行）"
    try:
        with session_factory() as db:
            config = settings
            if not zsxq_netdisk.resolve_cookie(settings, config):
                return "__SKIP__:未配置知识星球 Cookie，跳过"
            cooling = _cooldown_message(db)
            if cooling:
                return f"__SKIP__:{cooling}"
            ctx = SyncContext(settings, config, logger)
            remote_groups = ctx.client.groups()
            for group in remote_groups:
                gid = _trim(str(group.get("group_id")))
                if gid and upsert_group(db, gid, group):
                    ctx.changed_groups.add(gid)
            db.flush()
            db.commit()
            group_ids = _active_group_ids(db, remote_groups)
            try:
                try:
                    budget = int(config.get("zsxq.backfill-time-budget-seconds") or 300)
                except (TypeError, ValueError):
                    budget = 300
                budget = max(30, min(budget, 1800))
                deadline = time.monotonic() + budget
                parts = [backfill_topics(ctx, db, group_ids, logger, deadline=deadline)]
                columns_done = False
                if not _deadline_reached(deadline):
                    parts.append(_sync_columns(ctx, db, group_ids, logger, deadline=deadline))
                    columns_done = not _deadline_reached(deadline)
                if not _deadline_reached(deadline):
                    parts.append(backfill_images_files(ctx, db, logger, deadline=deadline))
                if not _deadline_reached(deadline):
                    parts.append(backfill_comments(ctx, db, logger, deadline=deadline))
                if _deadline_reached(deadline):
                    parts.append(f"本轮达到时间预算 {budget} 秒，剩余回填下次继续")
                if columns_done:
                    _state_set(db, "columns_last_ok", int(time.time() * 1000))
                _state_set(db, "risk_strikes", 0)
                db.commit()
                message = "；".join(parts) + f"（本轮接口 {ctx.requests} 次）"
                exported = zsxq_netdisk.export_topics(
                    settings,
                    db,
                    group_ids=sorted(ctx.changed_groups),
                    message=message,
                    sync_at=int(time.time() * 1000),
                    logger=logger,
                )
                if exported.get("error"):
                    message += f"；网盘数据同步失败：{exported['error']}"
                elif exported.get("groups"):
                    message += f"；网盘数据：{exported.get('topics', 0)} 条话题"
                return message
            except ZsxqApiError as exc:
                db.rollback()
                if exc.code in (1059, 40001, 429):
                    return _enter_cooldown(db, config, logger, exc)
                return f"知识星球回填失败（code={exc.code}）：{exc.message}"
    finally:
        RUN_LOCK.release()


def backfill_comments_job(settings, session_factory, logger) -> str:
    if not RUN_LOCK.acquire(blocking=False):
        return "__SKIP__:知识星球同步跳过（另一轮同步正在执行）"
    try:
        with session_factory() as db:
            config = settings
            if not zsxq_netdisk.resolve_cookie(settings, config):
                return "__SKIP__:未配置知识星球 Cookie，跳过"
            cooling = _cooldown_message(db)
            if cooling:
                return f"__SKIP__:{cooling}"
            ctx = SyncContext(settings, config, logger)
            try:
                message = backfill_comments(ctx, db, logger)
                _state_set(db, "risk_strikes", 0)
                db.commit()
                exported = zsxq_netdisk.export_topics(
                    settings,
                    db,
                    group_ids=sorted(ctx.changed_groups),
                    message=message,
                    sync_at=int(time.time() * 1000),
                    logger=logger,
                )
                if exported.get("error"):
                    message += f"；网盘数据同步失败：{exported['error']}"
                return message
            except ZsxqApiError as exc:
                db.rollback()
                if exc.code in (1059, 40001, 429):
                    return _enter_cooldown(db, config, logger, exc)
                return f"知识星球评论回填失败（code={exc.code}）：{exc.message}"
    finally:
        RUN_LOCK.release()


def sync_one_topic(settings, session_factory, topic_id: str, logger) -> dict:
    tid = _trim(topic_id)
    if not tid:
        return {"status": "FAILED", "message": "缺少话题 ID"}
    if not RUN_LOCK.acquire(blocking=False):
        return {"status": "SKIPPED", "message": "知识星球同步跳过（另一轮同步正在执行）"}
    try:
        with session_factory() as db:
            config = settings
            if not zsxq_netdisk.resolve_cookie(settings, config):
                return {"status": "SKIPPED", "message": "未配置知识星球 Cookie，跳过"}
            cooling = _cooldown_message(db)
            if cooling:
                return {"status": "SKIPPED", "message": cooling}
            ctx = SyncContext(settings, config, logger)
            local = db.execute(select(ZsxqTopic).where(ZsxqTopic.topic_id == tid)).scalars().first()
            try:
                detail = ctx.client.topic_detail(tid)
            except ZsxqApiError as exc:
                if exc.code in (1059, 40001, 429):
                    return {"status": "FAILED", "message": _enter_cooldown(db, config, logger, exc)}
                if _is_topic_deleted_error(exc):
                    if local is not None:
                        _set_topic_deleted(local, True)
                        db.flush()
                        db.commit()
                        if local.group_id:
                            zsxq_netdisk.export_topics(
                                settings,
                                db,
                                group_ids=[local.group_id],
                                message=f"话题已标记为已删除 topicId={tid}",
                                sync_at=int(time.time() * 1000),
                                logger=logger,
                            )
                    return {"status": "SUCCESS", "message": f"话题已在星球侧删除，已标记为已删除 topicId={tid}"}
                return {"status": "FAILED", "message": f"话题拉取失败：{exc.message}"}
            if not detail:
                if local is not None:
                    _set_topic_deleted(local, True)
                    db.flush()
                    db.commit()
                    if local.group_id:
                        zsxq_netdisk.export_topics(
                            settings,
                            db,
                            group_ids=[local.group_id],
                            message=f"话题已标记为已删除 topicId={tid}",
                            sync_at=int(time.time() * 1000),
                            logger=logger,
                        )
                    return {"status": "SUCCESS", "message": f"话题已在星球侧删除，已标记为已删除 topicId={tid}"}
                return {"status": "FAILED", "message": f"话题不存在或已删除 topicId={tid}"}
            gid = local.group_id if local and local.group_id else _trim((detail.get("group") or {}).get("group_id"))
            column_id = local.column_id if local and local.column_id else None
            row = upsert_topic(db, ctx, gid or "", tid, detail, column_id)
            keys, complete = store_topic_images(settings, tid, detail)
            row.images = json.dumps(keys, ensure_ascii=False)
            if keys:
                row.cover = keys[0]
            if complete:
                row.image_synced_at = int(time.time() * 1000)
                row.image_fail_count = 0
            sync_files_from_talk(db, tid, gid or "", detail.get("talk"))
            row.file_synced_at = int(time.time() * 1000)
            row.file_fail_count = 0
            db.commit()
            comments = fetch_comments(db, ctx, gid or "", tid)
            row.comment_count = int(detail.get("comments_count") or 0)
            _state_set(db, "risk_strikes", 0)
            db.commit()
            if gid:
                ctx.changed_groups.add(gid)
            message = f"话题已同步 topicId={tid}，评论 {comments} 条，图片 {len(keys)} 张（本轮接口 {ctx.requests} 次）"
            exported = zsxq_netdisk.export_topics(
                settings,
                db,
                group_ids=[gid] if gid else [],
                message=message,
                sync_at=int(time.time() * 1000),
                logger=logger,
            )
            if exported.get("error"):
                message += f"；网盘数据同步失败：{exported['error']}"
            return {"status": "SUCCESS", "message": message}
    finally:
        RUN_LOCK.release()


def clear_scraped_data(db, settings, group_id: str | None) -> dict:
    gid = _trim(group_id) or None
    topic_stmt = select(ZsxqTopic)
    comment_stmt = select(ZsxqComment)
    column_stmt = select(ZsxqColumn)
    file_stmt = select(ZsxqFile)
    if gid:
        topic_stmt = topic_stmt.where(ZsxqTopic.group_id == gid)
        comment_stmt = comment_stmt.where(ZsxqComment.group_id == gid)
        column_stmt = column_stmt.where(ZsxqColumn.group_id == gid)
        file_stmt = file_stmt.where(ZsxqFile.group_id == gid)
    topics = db.execute(topic_stmt).scalars().all()
    comments = db.execute(comment_stmt).scalars().all()
    columns = db.execute(column_stmt).scalars().all()
    files = db.execute(file_stmt).scalars().all()
    image_keys: set[str] = set()
    for topic in topics:
        image_keys.update(parse_keys(topic.images))
        if topic.cover and is_managed_image_key(topic.cover):
            image_keys.add(topic.cover)
    file_keys = [f.s3_key for f in files if f.s3_key]
    for row in comments:
        db.delete(row)
    for row in columns:
        db.delete(row)
    for row in topics:
        db.delete(row)
    for row in files:
        db.delete(row)
    if gid:
        state = db.get(ZsxqSyncState, gid)
        if state is not None:
            db.delete(state)
    else:
        for state in db.execute(select(ZsxqSyncState)).scalars().all():
            db.delete(state)
    for key in ("columns_last_ok",):
        row = db.get(ZsxqJobState, key)
        if row is not None:
            db.delete(row)
    db.flush()
    retained: set[str] = set()
    for topic in db.execute(select(ZsxqTopic)).scalars().all():
        retained.update(parse_keys(topic.images))
        if topic.cover and is_managed_image_key(topic.cover):
            retained.add(topic.cover)
    deleted_images = 0
    for key in image_keys:
        if key not in retained:
            try:
                object_storage.delete_object(settings, key)
            except Exception:
                pass
            deleted_images += 1
    for key in file_keys:
        try:
            object_storage.delete_object(settings, key)
        except Exception:
            pass
    zsxq_netdisk.export_topics(
        settings,
        db,
        group_ids=[gid] if gid else None,
        message=f"已清空知识星球数据{f'（{gid}）' if gid else ''}",
        sync_at=int(time.time() * 1000),
        replace_groups=True,
        logger=None,
    )
    return {
        "topics": len(topics),
        "comments": len(comments),
        "columns": len(columns),
        "images": deleted_images,
        "files": len(file_keys),
    }
