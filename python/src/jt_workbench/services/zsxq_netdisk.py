from __future__ import annotations

import hashlib
import json
import re
import time
from datetime import datetime
from typing import Any

from sqlalchemy import select

from jt_workbench.models import (
    ZsxqColumn,
    ZsxqComment,
    ZsxqFile,
    ZsxqGroup,
    ZsxqJobState,
    ZsxqSyncState,
    ZsxqTopic,
)
from jt_workbench.netdisk_paths import (
    LEGACY_ZSXQ_CONFIG,
    LEGACY_ZSXQ_META,
    LEGACY_ZSXQ_TOPICS_PREFIX,
    PREVIOUS_ZSXQ_CONFIG,
    PREVIOUS_ZSXQ_META,
    PREVIOUS_ZSXQ_TOPICS_PREFIX,
    ZSXQ_CONFIG,
    ZSXQ_META,
    ZSXQ_TOPICS_PREFIX,
)
from jt_workbench.services import object_storage

NETDISK_FOLDER = "知识星球"
CONFIG_KEY = f"{object_storage.KEY_PREFIX}{ZSXQ_CONFIG}"
PREVIOUS_CONFIG_KEY = f"{object_storage.KEY_PREFIX}{PREVIOUS_ZSXQ_CONFIG}"
LEGACY_CONFIG_KEY = f"{object_storage.KEY_PREFIX}{LEGACY_ZSXQ_CONFIG}"
META_KEY = f"{object_storage.KEY_PREFIX}{ZSXQ_META}"
PREVIOUS_META_KEY = f"{object_storage.KEY_PREFIX}{PREVIOUS_ZSXQ_META}"
LEGACY_META_KEY = f"{object_storage.KEY_PREFIX}{LEGACY_ZSXQ_META}"
TOPICS_PREFIX = f"{object_storage.KEY_PREFIX}{ZSXQ_TOPICS_PREFIX}"
PREVIOUS_TOPICS_PREFIX = f"{object_storage.KEY_PREFIX}{PREVIOUS_ZSXQ_TOPICS_PREFIX}"
LEGACY_TOPICS_PREFIX = f"{object_storage.KEY_PREFIX}{LEGACY_ZSXQ_TOPICS_PREFIX}"
CONFIG_LEGACY_KEYS = (PREVIOUS_CONFIG_KEY, LEGACY_CONFIG_KEY)
META_LEGACY_KEYS = (PREVIOUS_META_KEY, LEGACY_META_KEY)

_IMG_SRC_RE = re.compile(r'(?i)(<img\b[^>]*?\bsrc\s*=\s*["\'])((?:https?:)?//images\.zsxq\.com/[^"\']+)(["\'][^>]*>)')


def _log(logger, message: str, *, warn: bool = False) -> None:
    if logger is None:
        return
    try:
        if warn and hasattr(logger, "warning"):
            logger.warning(message)
        elif hasattr(logger, "info"):
            logger.info(message)
    except Exception:
        pass


def _now_ms() -> int:
    return int(time.time() * 1000)


def _ms(value) -> int:
    if value is None:
        return 0
    if isinstance(value, datetime):
        try:
            return int(value.timestamp() * 1000)
        except Exception:
            return 0
    if isinstance(value, (int, float)):
        return int(value)
    return 0


def group_key(group_id: str) -> str:
    raw = str(group_id or "")
    cleaned = []
    for ch in raw.strip():
        if ch.isascii() and (ch.isalnum() or ch in "_-"):
            cleaned.append(ch)
        else:
            cleaned.append("_")
    key = "".join(cleaned)
    if not key or len(key) > 80:
        return "g" + hashlib.sha1(raw.encode("utf-8")).hexdigest()
    return key


def topic_key(group_id: str) -> str:
    return f"{TOPICS_PREFIX}{group_key(group_id)}.json"


def previous_topic_key(group_id: str) -> str:
    return f"{PREVIOUS_TOPICS_PREFIX}{group_key(group_id)}.json"


def legacy_topic_key(group_id: str) -> str:
    return f"{LEGACY_TOPICS_PREFIX}{group_key(group_id)}.json"


def topic_legacy_keys(group_id: str) -> tuple[str, str]:
    return (previous_topic_key(group_id), legacy_topic_key(group_id))


def _basename(key: Any) -> str:
    value = str(key or "").strip().replace("\\", "/")
    if not value:
        return ""
    name = value.rsplit("/", 1)[-1].strip()
    if not name or name.startswith(".") or ".." in name:
        return ""
    return name


def _parse_keys(raw: str | None) -> list[str]:
    if not raw:
        return []
    try:
        data = json.loads(raw)
    except (TypeError, ValueError):
        return []
    if not isinstance(data, list):
        return []
    return [str(item).strip() for item in data if item and str(item).strip()]


def _image_keys(raw: str | None) -> list[str]:
    result: list[str] = []
    for key in _parse_keys(raw):
        name = _basename(key)
        if name and name not in result:
            result.append(name)
    return result


def _remote_available(settings) -> bool:
    try:
        status = object_storage.baidu_client(settings).status()
        return bool(status.get("configured") and status.get("authorized"))
    except Exception:
        return False


def _image_cache(settings) -> set[str]:
    cache = getattr(settings, "_zsxq_image_names", None)
    if cache is None:
        cache = set()
        try:
            setattr(settings, "_zsxq_image_names", cache)
        except Exception:
            pass
    return cache


def _load_image_cache(settings) -> bool:
    """一次性列出网盘 知识星球图片/ 目录，避免逐张图片调用 filemetas 校验。"""
    if getattr(settings, "_zsxq_image_names_loaded", False):
        return True
    cache = _image_cache(settings)
    try:
        client = object_storage.baidu_client(settings)
        remote_dir = f"{client.cfg.root_path}/知识星球图片"
        items = client.list_dir(remote_dir)
    except Exception:
        return False
    for item in items or []:
        if not isinstance(item, dict) or item.get("isdir"):
            continue
        name = str(item.get("server_filename") or _basename(item.get("path")) or "").strip()
        if name:
            cache.add(name)
    try:
        setattr(settings, "_zsxq_image_names_loaded", True)
    except Exception:
        pass
    return True


def mark_netdisk_image(settings, key: str | None) -> None:
    name = _basename(key)
    if name:
        _image_cache(settings).add(name)


def image_exists_in_netdisk(settings, key: str | None) -> bool:
    name = _basename(key)
    if not name:
        return False
    cache = _image_cache(settings)
    if name in cache:
        return True
    if _load_image_cache(settings):
        return name in cache
    try:
        return object_storage.object_exists(settings, key)
    except Exception:
        return False


def _ensure_netdisk_image(settings, key: str, verified: set[str] | None = None) -> str:
    """确保图片存在于网盘 知识星球图片/ 目录，返回共享文件名（sha1.ext）。"""
    name = _basename(key)
    if not name:
        return ""
    target = f"{object_storage.KEY_PREFIX}知识星球图片/{name}"
    if str(key or "").strip() == target:
        return name
    cache = verified if verified is not None else _image_cache(settings)
    if name in cache:
        cache.add(name)
        return name
    if image_exists_in_netdisk(settings, target):
        cache.add(name)
        return name
    key_text = str(key or "").strip()
    # 新 worker 已移除旧 S3 存储，旧 zsxq-img/... key 在百度网盘不存在，直接跳过避免逐张请求拖慢导出。
    if key_text.startswith(object_storage.KEY_PREFIX):
        try:
            data = object_storage.read_object(settings, key_text)
            if data:
                object_storage.save_object(settings, target, data)
        except Exception:
            pass
    cache.add(name)
    return name


def _read_json_source(
    settings, key: str, legacy_keys: tuple[str, ...] = ()
) -> tuple[dict[str, Any] | None, str | None]:
    for candidate in (key, *legacy_keys):
        if not candidate:
            continue
        try:
            raw = object_storage.read_object(settings, candidate)
            data = json.loads(raw.decode("utf-8"))
            if isinstance(data, dict):
                return data, candidate
        except Exception:
            continue
    return None, None


def _read_json(settings, key: str, legacy_keys: tuple[str, ...] = ()) -> dict[str, Any] | None:
    data, _ = _read_json_source(settings, key, legacy_keys)
    return data


def _save_json(settings, key: str, data: dict[str, Any]) -> None:
    payload = json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    object_storage.save_object(settings, key, payload)


def load_cookie(settings) -> str:
    """读取网盘共享 Cookie（.db/知识星球/config.json，兼容旧路径）。"""
    if not _remote_available(settings):
        return ""
    data, source = _read_json_source(settings, CONFIG_KEY, CONFIG_LEGACY_KEYS)
    if not data:
        return ""
    if source != CONFIG_KEY:
        try:
            _save_json(settings, CONFIG_KEY, data)
        except Exception:
            pass
    return str(data.get("cookie") or "").strip()


def save_cookie(settings, cookie: str) -> bool:
    value = str(cookie or "").strip()
    if not value or not _remote_available(settings):
        return False
    try:
        existing = _read_json(settings, CONFIG_KEY, CONFIG_LEGACY_KEYS) or {}
        payload = dict(existing)
        payload["cookie"] = value
        payload["updatedAt"] = _now_ms()
        _save_json(settings, CONFIG_KEY, payload)
        return True
    except Exception:
        return False


def clear_cookie(settings) -> bool:
    if not _remote_available(settings):
        return False
    try:
        for key in (CONFIG_KEY, *CONFIG_LEGACY_KEYS):
            if object_storage.object_exists(settings, key):
                object_storage.delete_object(settings, key)
        return True
    except Exception:
        return False


def seed_cookie(settings, cookie: str) -> bool:
    """网盘尚无 Cookie 时，用服务端配置里的 Cookie 初始化网盘配置。"""
    value = str(cookie or "").strip()
    if not value or not _remote_available(settings):
        return False
    if load_cookie(settings):
        return False
    return save_cookie(settings, value)


def resolve_cookie(settings, config) -> str:
    remote = load_cookie(settings)
    if remote:
        return remote
    local = ""
    try:
        local = (config.get_string("zsxq.cookie") or "").strip()
    except Exception:
        local = ""
    if local:
        seed_cookie(settings, local)
    return local


def existing_image_key(settings, url: str) -> str | None:
    """仅查询网盘已存在的图片 key，不下载。"""
    if not url or not url.startswith("https://images.zsxq.com/"):
        return None
    digest = hashlib.sha1(url.encode("utf-8")).hexdigest()
    prefix = object_storage.namespace_prefix("zsxq-image")
    for ext in ("jpg", "png", "webp", "gif"):
        key = f"{prefix}{digest}.{ext}"
        if image_exists_in_netdisk(settings, key):
            return key
    return None


def _rewrite_article_images(settings, raw: str | None, verified: set[str] | None = None) -> str:
    source = str(raw or "")
    if not source or "images.zsxq.com" not in source:
        return source

    cache: dict[str, str] = {}

    def repl(match):
        url = match.group(2).strip()
        if url.startswith("//"):
            url = "https:" + url
        if not url.startswith("https://images.zsxq.com/"):
            return match.group(0)
        if url not in cache:
            key = existing_image_key(settings, url)
            name = _ensure_netdisk_image(settings, key or "", verified) if key else ""
            cache[url] = f"/__jtmedia__/{name}" if name else ""
        target = cache[url]
        if not target:
            return match.group(0)
        return f"{match.group(1)}{target}{match.group(3)}"

    try:
        return _IMG_SRC_RE.sub(repl, source)
    except Exception:
        return source


def _topic_payload(
    topic: ZsxqTopic,
    comments: list[ZsxqComment],
    files: list[ZsxqFile],
    settings,
    verified_images: set[str] | None = None,
) -> dict[str, Any]:
    images: list[str] = []
    for raw_key in _parse_keys(topic.images):
        name = _ensure_netdisk_image(settings, raw_key, verified_images)
        if name and name not in images:
            images.append(name)
    cover = _ensure_netdisk_image(settings, topic.cover or "", verified_images) or None
    return {
        "topicId": topic.topic_id or "",
        "groupId": topic.group_id or "",
        "columnId": topic.column_id or None,
        "digest": topic.digest or "",
        "author": topic.author,
        "authorId": topic.author_id,
        "lastCommentTime": topic.last_comment_time,
        "commentCount": int(topic.comment_count or 0),
        "hasOwnerComment": bool(topic.has_owner_comment),
        "commentSyncedAt": topic.comment_synced_at,
        "images": images,
        "imageSyncedAt": topic.image_synced_at,
        "cover": cover,
        "visible": True if topic.visible is None else bool(topic.visible),
        "deleted": bool(topic.deleted),
        "deletedAt": topic.deleted_at,
        "topicUid": topic.topic_uid,
        "digested": bool(topic.digested),
        "articleTitle": topic.article_title,
        "articleUrl": topic.article_url,
        "articleContent": _rewrite_article_images(settings, topic.article_content, verified_images),
        "articleSyncedAt": topic.article_synced_at,
        "sourceCreateTime": topic.source_create_time or "",
        "likesCount": int(topic.likes_count or 0),
        "type": topic.type,
        "answered": topic.answered,
        "questionee": topic.questionee,
        "questioneeId": topic.questionee_id,
        "questionText": topic.question_text,
        "answerOwner": topic.answer_owner,
        "answerOwnerId": topic.answer_owner_id,
        "answerText": topic.answer_text,
        "files": [
            {
                "fileId": row.file_id or "",
                "name": row.name or "",
                "size": int(row.file_size or 0),
                "contentType": row.content_type or "",
                "sourceCreateTime": row.source_create_time or "",
            }
            for row in files
        ],
        "comments": [
            {
                "commentId": row.comment_id or "",
                "parentCommentId": row.parent_comment_id or "",
                "author": row.author or "",
                "replyTo": row.reply_to or "",
                "text": row.text or "",
                "images": [
                    name
                    for name in (
                        _ensure_netdisk_image(settings, raw_key, verified_images)
                        for raw_key in _parse_keys(row.images)
                    )
                    if name
                ],
                "sourceCreateTime": row.source_create_time or "",
            }
            for row in comments
        ],
        "updateTime": max(
            _ms(topic.update_time),
            int(topic.comment_synced_at or 0),
            int(topic.image_synced_at or 0),
            int(topic.article_synced_at or 0),
        ),
    }


def _safe_time(value, fallback: int) -> int:
    try:
        number = int(value or 0)
    except (TypeError, ValueError):
        number = 0
    return number if number > 0 else fallback


def _merge_topic_maps(remote: dict[str, Any] | None, local: dict[str, Any]) -> dict[str, Any]:
    merged: dict[str, Any] = {}
    for topic_id, item in (remote or {}).items():
        if isinstance(item, dict) and str(topic_id).strip():
            merged[str(topic_id)] = item
    for topic_id, item in local.items():
        existing = merged.get(topic_id)
        if not isinstance(existing, dict):
            merged[topic_id] = item
            continue
        try:
            old_time = int(existing.get("updateTime") or 0)
        except (TypeError, ValueError):
            old_time = 0
        try:
            new_time = int(item.get("updateTime") or 0)
        except (TypeError, ValueError):
            new_time = 0
        if new_time >= old_time:
            merged[topic_id] = item
    return merged


def _build_group_topics(settings, db, group_ids: list[str] | None) -> dict[str, dict[str, Any]]:
    stmt = select(ZsxqTopic)
    if group_ids is not None:
        if not group_ids:
            return {}
        stmt = stmt.where(ZsxqTopic.group_id.in_(group_ids))
    topics = db.execute(stmt).scalars().all()
    topic_ids = [row.topic_id for row in topics if row.topic_id]
    comments_by_topic: dict[str, list[ZsxqComment]] = {}
    files_by_topic: dict[str, list[ZsxqFile]] = {}
    if topic_ids:
        comments = db.execute(
            select(ZsxqComment)
            .where(ZsxqComment.topic_id.in_(topic_ids))
            .order_by(ZsxqComment.source_create_time.asc(), ZsxqComment.create_time.asc(), ZsxqComment.id.asc())
        ).scalars().all()
        for row in comments:
            comments_by_topic.setdefault(row.topic_id or "", []).append(row)
        files = db.execute(select(ZsxqFile).where(ZsxqFile.topic_id.in_(topic_ids))).scalars().all()
        for row in files:
            files_by_topic.setdefault(row.topic_id or "", []).append(row)
    grouped: dict[str, dict[str, Any]] = {}
    verified_images = _image_cache(settings)
    for row in topics:
        gid = row.group_id or ""
        tid = row.topic_id or row.id or ""
        if not gid or not tid:
            continue
        grouped.setdefault(gid, {})[tid] = _topic_payload(
            row,
            comments_by_topic.get(row.topic_id or "", []),
            files_by_topic.get(row.topic_id or "", []),
            settings,
            verified_images,
        )
    return grouped


def _state_int(db, key: str) -> int:
    row = db.get(ZsxqJobState, key)
    return int(row.long_value) if row is not None and row.long_value is not None else 0


def _build_meta(db, remote_meta: dict[str, Any] | None, group_ids: list[str] | None, topic_counts: dict[str, int],
                sync_at: int | None, message: str | None) -> dict[str, Any]:
    remote_meta = remote_meta or {}
    remote_groups = {
        str(item.get("id")): item
        for item in (remote_meta.get("groups") or [])
        if isinstance(item, dict) and item.get("id")
    }
    remote_columns = {
        str(item.get("columnId")): item
        for item in (remote_meta.get("columns") or [])
        if isinstance(item, dict) and item.get("columnId")
    }
    remote_cursors = dict(remote_meta.get("cursors") or {})
    remote_counts = dict(remote_meta.get("topicCounts") or {})

    groups_rows = db.execute(select(ZsxqGroup)).scalars().all()
    columns_rows = db.execute(select(ZsxqColumn)).scalars().all()
    sync_rows = db.execute(select(ZsxqSyncState)).scalars().all()

    if group_ids is None:
        groups = []
        columns = []
        cursors: dict[str, str] = {}
        counts: dict[str, int] = {}
    else:
        target = set(group_ids)
        groups = [dict(remote_groups[key]) for key in remote_groups if key not in target]
        columns = [
            dict(item)
            for item in remote_columns.values()
            if str(item.get("groupId") or "") not in target
        ]
        cursors = {key: value for key, value in remote_cursors.items() if key not in target}
        counts = {key: value for key, value in remote_counts.items() if key not in target}

    for row in groups_rows:
        if group_ids is not None and row.id not in group_ids:
            continue
        payload = {
            "id": row.id,
            "name": row.name or row.id,
            "introduction": row.introduction or "",
            "ownerId": row.owner_id or "",
            "owner": row.owner or "",
            "logo": row.logo or "",
            "memberCount": int(row.member_count or 0),
            "enabled": True if row.enabled is None else bool(row.enabled),
        }
        old = remote_groups.get(row.id) or {}
        if old and old.get("logo") and not payload["logo"]:
            payload["logo"] = old.get("logo")
        if old and old.get("memberCount") and not payload["memberCount"]:
            payload["memberCount"] = old.get("memberCount")
        groups.append(payload)
    for row in columns_rows:
        if group_ids is not None and row.group_id not in group_ids:
            continue
        columns.append({
            "columnId": row.column_id or "",
            "groupId": row.group_id or "",
            "name": row.name or "",
            "description": row.description or "",
            "coverUrl": row.cover_url or "",
            "topicsCount": int(row.topics_count or 0),
            "lastSyncAt": int(row.last_sync_at or 0),
        })
    for row in sync_rows:
        if group_ids is not None and row.group_id not in group_ids:
            continue
        if row.cursor_value:
            cursors[row.group_id] = row.cursor_value
    for gid in (group_ids if group_ids is not None else list(topic_counts.keys())):
        if gid in topic_counts:
            counts[gid] = int(topic_counts[gid])

    existing_sync_at = _safe_time(remote_meta.get("lastSyncAt"), 0)
    state_sync_at = max([int(row.last_sync_at or 0) for row in sync_rows] + [0])
    if sync_at is not None:
        last_sync_at = int(sync_at)
    else:
        last_sync_at = max(existing_sync_at, state_sync_at, _state_int(db, "columns_last_ok"))
    last_message = str(message or remote_meta.get("lastSyncMessage") or "").strip()
    risk_until = _state_int(db, "risk_until")
    risk_strikes = _state_int(db, "risk_strikes")
    if risk_until <= int(remote_meta.get("riskUntil") or 0):
        risk_until = int(remote_meta.get("riskUntil") or 0)
        risk_strikes = max(risk_strikes, int(remote_meta.get("riskStrikes") or 0))
    return {
        "groups": groups,
        "columns": columns,
        "cursors": cursors,
        "topicCounts": counts,
        "columnsLastOk": max(int(remote_meta.get("columnsLastOk") or 0), _state_int(db, "columns_last_ok")),
        "lastSyncAt": last_sync_at,
        "lastSyncMessage": last_message or "服务端已同步到网盘",
        "riskUntil": risk_until,
        "riskStrikes": risk_strikes,
    }


def export_topics(
    settings,
    db,
    *,
    group_ids: list[str] | None = None,
    message: str | None = None,
    sync_at: int | None = None,
    replace_groups: bool = False,
    logger=None,
) -> dict[str, Any]:
    """把服务端 SQLite 中的知识星球数据导出为网盘共享 JSON（.db/知识星球/）。"""
    if not _remote_available(settings):
        return {"skipped": True, "groups": 0, "topics": 0, "message": "百度网盘未授权或存储后端不是百度网盘"}
    try:
        if group_ids is None:
            group_rows = db.execute(select(ZsxqGroup)).scalars().all()
            targets = [row.id for row in group_rows if row.id]
        else:
            targets = []
            for gid in group_ids:
                value = str(gid or "").strip()
                if value and value not in targets:
                    targets.append(value)
        started = time.monotonic()
        remote_meta, meta_source = _read_json_source(settings, META_KEY, META_LEGACY_KEYS)
        if remote_meta is None and group_ids is not None:
            group_ids = None
            group_rows = db.execute(select(ZsxqGroup)).scalars().all()
            targets = [row.id for row in group_rows if row.id]
        grouped = _build_group_topics(settings, db, targets if group_ids is not None else None)
        build_seconds = time.monotonic() - started
        remote_counts = dict((remote_meta or {}).get("topicCounts") or {})
        topic_counts = {str(k): int(v) for k, v in remote_counts.items() if isinstance(v, (int, float))}
        written_topics = 0
        for gid in targets:
            local_topics = grouped.get(gid, {})
            new_topic_key = topic_key(gid)
            remote_file, topic_source = _read_json_source(
                settings, new_topic_key, topic_legacy_keys(gid)
            )
            remote_file = remote_file or {}
            remote_topics = remote_file.get("topics") if isinstance(remote_file.get("topics"), dict) else {}
            if replace_groups:
                merged = local_topics
            else:
                merged = _merge_topic_maps(remote_topics, local_topics)
            needs_write = (
                replace_groups
                or merged != (remote_topics if isinstance(remote_topics, dict) else {})
                or (topic_source is not None and topic_source != new_topic_key)
            )
            if needs_write:
                _save_json(settings, new_topic_key, {"topics": merged})
            topic_counts[gid] = len(merged)
            written_topics += len(local_topics)
        meta = _build_meta(
            db,
            remote_meta,
            targets if group_ids is not None else None,
            topic_counts,
            sync_at,
            message,
        )
        if meta != remote_meta or (meta_source is not None and meta_source != META_KEY):
            _save_json(settings, META_KEY, meta)
        _log(
            logger,
            f"知识星球导出完成：{len(targets)} 个星球 / {written_topics} 条话题，"
            f"构建 {build_seconds:.1f}s，总耗时 {time.monotonic() - started:.1f}s",
        )
        return {
            "skipped": False,
            "groups": len(targets),
            "topics": written_topics,
            "message": f"已导出 {len(targets)} 个星球 / {written_topics} 条话题到网盘",
        }
    except Exception as exc:
        _log(logger, f"知识星球数据导出到网盘失败：{exc}", warn=True)
        return {"skipped": False, "error": str(exc), "groups": 0, "topics": 0, "message": f"导出网盘失败：{exc}"}


def remove_groups(settings, group_ids: list[str] | None = None, *, logger=None) -> None:
    """删除网盘上的星球数据文件（清空数据 / 删除星球时调用）。"""
    if not _remote_available(settings):
        return
    try:
        meta = _read_json(settings, META_KEY, META_LEGACY_KEYS) or {}
        targets = list(group_ids or [])
        if group_ids is None:
            for gid in list((meta.get("topicCounts") or {}).keys()):
                if gid not in targets:
                    targets.append(gid)
            for item in meta.get("groups") or []:
                gid = str((item or {}).get("id") or "")
                if gid and gid not in targets:
                    targets.append(gid)
        target_set = set(targets)
        for gid in targets:
            for key in (topic_key(gid), *topic_legacy_keys(gid)):
                try:
                    if object_storage.object_exists(settings, key):
                        object_storage.delete_object(settings, key)
                except Exception:
                    pass
        if group_ids is None:
            meta["groups"] = []
            meta["columns"] = []
            meta["cursors"] = {}
            meta["topicCounts"] = {}
        else:
            meta["groups"] = [
                item for item in (meta.get("groups") or [])
                if str((item or {}).get("id") or "") not in target_set
            ]
            meta["columns"] = [
                item for item in (meta.get("columns") or [])
                if str((item or {}).get("groupId") or "") not in target_set
            ]
            meta["cursors"] = {k: v for k, v in (meta.get("cursors") or {}).items() if k not in target_set}
            meta["topicCounts"] = {k: v for k, v in (meta.get("topicCounts") or {}).items() if k not in target_set}
        _save_json(settings, META_KEY, meta)
    except Exception as exc:
        _log(logger, f"清理网盘知识星球数据失败：{exc}", warn=True)
