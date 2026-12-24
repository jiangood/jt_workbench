from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import sqlite3
import threading
import time
from collections import deque
from datetime import datetime
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlparse
from zoneinfo import ZoneInfo

from jt_workbench import __version__
from jt_workbench.services import baidu_pan, object_storage, zsxq_netdisk
from jt_workbench.util import read_json_file

SHANGHAI = ZoneInfo("Asia/Shanghai")
DEFAULT_PORT = 8080
DEFAULT_TOKEN = "jt-workbench-debug"
LOG_BUFFER_SIZE = 800
SENSITIVE_KEY_PARTS = ("secret", "password", "token", "cookie", "pass")
_LOG_SECRET_RE = re.compile(r"(?i)(access_token|refresh_token|password|cookie|authorization)=([^&\s\"']+)")


class MemoryLogHandler(logging.Handler):
    """保留最近日志，供调试 HTTP 端查看。"""

    def __init__(self, maxlen: int = LOG_BUFFER_SIZE):
        super().__init__()
        self.records: deque[str] = deque(maxlen=maxlen)
        self._lock = threading.Lock()
        self.setFormatter(
            logging.Formatter(
                "%(asctime)s %(levelname)s [%(name)s] %(message)s",
                datefmt="%Y-%m-%d %H:%M:%S",
            )
        )

    def emit(self, record: logging.LogRecord) -> None:
        try:
            line = self.format(record)
        except Exception:
            return
        line = _LOG_SECRET_RE.sub(r"\1=***", line)
        with self._lock:
            self.records.append(line)

    def tail(self, limit: int = 200) -> list[str]:
        with self._lock:
            items = list(self.records)
        if limit > 0:
            items = items[-limit:]
        return items


class RuntimeState:
    def __init__(self):
        self.started_at = time.time()
        self.logs = MemoryLogHandler()
        self.migration_running = False
        self.migration_started_at: float | None = None
        self.migration_finished_at: float | None = None
        self._action_lock = threading.Lock()
        self._actions_running: set[str] = set()
        self._action_threads: list[threading.Thread] = []

    def start_action(self, name: str) -> bool:
        with self._action_lock:
            if name in self._actions_running:
                return False
            self._actions_running.add(name)
            return True

    def finish_action(self, name: str) -> None:
        with self._action_lock:
            self._actions_running.discard(name)

    def actions_running(self) -> list[str]:
        with self._action_lock:
            return sorted(self._actions_running)


RUNTIME = RuntimeState()


def _iso(timestamp: float | None) -> str | None:
    if not timestamp:
        return None
    try:
        return datetime.fromtimestamp(timestamp, SHANGHAI).isoformat(timespec="seconds")
    except Exception:
        return None


def _hash_text(value: str | None) -> str | None:
    text = str(value or "").strip()
    if not text:
        return None
    return hashlib.sha256(text.encode("utf-8")).hexdigest()[:12]


def _cookie_summary(cookie: str | None) -> dict[str, Any]:
    value = str(cookie or "").strip()
    token = ""
    for part in value.split(";"):
        item = part.strip()
        if "=" in item:
            key, val = item.split("=", 1)
            if key.strip() == "zsxq_access_token":
                token = val.strip()
                break
    return {
        "present": bool(value),
        "length": len(value),
        "hasAccessToken": bool(token),
        "accessTokenLength": len(token),
        "hash": _hash_text(value),
    }


def _read_worker_db(settings) -> dict[str, Any]:
    db_path = Path(settings.db_path)
    if not db_path.is_file():
        return {"exists": False}
    result: dict[str, Any] = {"exists": True, "tables": {}}
    try:
        conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=5)
        conn.row_factory = sqlite3.Row
    except sqlite3.Error as exc:
        return {"exists": True, "error": str(exc)}
    try:
        for table in (
            "zsxq_group",
            "zsxq_column",
            "zsxq_topic",
            "zsxq_comment",
            "zsxq_file",
            "zsxq_job_state",
            "zsxq_sync_state",
            "worker_state",
        ):
            try:
                count = conn.execute(f'select count(*) from "{table}"').fetchone()[0]
                result["tables"][table] = count
            except sqlite3.Error:
                continue
        try:
            result["groups"] = [
                {
                    "id": row["id"],
                    "name": row["name"],
                    "owner": row["owner"],
                    "memberCount": row["member_count"],
                    "enabled": row["enabled"],
                }
                for row in conn.execute(
                    "select id, name, owner, member_count, enabled from zsxq_group order by id"
                ).fetchall()
            ]
        except sqlite3.Error:
            pass
        try:
            result["jobState"] = {
                str(row["state_key"]): row["long_value"]
                for row in conn.execute("select state_key, long_value from zsxq_job_state").fetchall()
            }
        except sqlite3.Error:
            pass
        try:
            result["syncState"] = [
                {
                    "groupId": row["group_id"],
                    "cursor": row["cursor_value"],
                    "lastSyncAt": row["last_sync_at"],
                    "lastSyncAtText": _iso((row["last_sync_at"] or 0) / 1000) if row["last_sync_at"] else None,
                }
                for row in conn.execute(
                    "select group_id, cursor_value, last_sync_at from zsxq_sync_state order by group_id"
                ).fetchall()
            ]
        except sqlite3.Error:
            pass
        try:
            row = conn.execute(
                "select max(source_create_time) as maxSource, max(update_time) as maxUpdate, "
                "sum(case when deleted = 1 then 1 else 0 end) as deletedCount, "
                "sum(case when visible = 0 then 1 else 0 end) as hiddenCount from zsxq_topic"
            ).fetchone()
            result["topics"] = {
                "latestSourceCreateTime": row["maxSource"],
                "latestLocalUpdateTime": row["maxUpdate"],
                "deletedCount": row["deletedCount"] or 0,
                "hiddenCount": row["hiddenCount"] or 0,
            }
        except sqlite3.Error:
            pass
        try:
            result["latestTopics"] = [
                {
                    "topicId": row["topic_id"],
                    "groupId": row["group_id"],
                    "sourceCreateTime": row["source_create_time"],
                    "localUpdateTime": row["update_time"],
                    "commentCount": row["comment_count"],
                }
                for row in conn.execute(
                    "select topic_id, group_id, source_create_time, update_time, comment_count "
                    "from zsxq_topic order by update_time desc limit 5"
                ).fetchall()
            ]
        except sqlite3.Error:
            pass
    finally:
        conn.close()
    return result


def _config_summary(settings) -> dict[str, Any]:
    keys = sorted(settings.config.keys())
    safe_values: dict[str, Any] = {}
    for key in (
        "storage.baidu.app-name",
        "storage.baidu.cache-max-mb",
        "zsxq.head-pages",
        "zsxq.page-pause-seconds",
        "zsxq.topic-pause-seconds",
        "zsxq.risk-retry-count",
        "zsxq.risk-retry-pause-seconds",
        "zsxq.risk-cooldown-minutes",
        "zsxq.delete-check-batch",
        "zsxq.backfill-enabled",
        "zsxq.column-sync-interval-hours",
    ):
        if key in settings.config:
            safe_values[key] = settings.get(key)
    env_present = sorted(
        key
        for key in os.environ
        if key.startswith(("BAIDU_", "SYS_FILE_", "ZSXQ_", "LEGACY_", "WORKER_", "SMTP_", "EMAIL_"))
    )
    return {
        "workerConfigPath": str(settings.config_path),
        "workerConfigExists": Path(settings.config_path).is_file(),
        "configKeys": keys,
        "values": safe_values,
        "envKeysPresent": env_present,
        "localCookie": _cookie_summary(settings.get_string("zsxq.cookie")),
    }


def _zsxq_netdisk_summary(settings) -> dict[str, Any]:
    result: dict[str, Any] = {}
    try:
        result["remoteAvailable"] = bool(zsxq_netdisk._remote_available(settings))
    except Exception as exc:
        result["remoteAvailable"] = False
        result["remoteAvailableError"] = str(exc)
    try:
        remote = zsxq_netdisk.load_cookie(settings)
        result["remoteCookie"] = _cookie_summary(remote)
    except Exception as exc:
        result["remoteCookie"] = {"present": False, "error": str(exc)}
    try:
        meta_key = zsxq_netdisk.META_KEY
        if object_storage.object_exists(settings, meta_key):
            raw = object_storage.read_object(settings, meta_key)
            meta = json.loads(raw.decode("utf-8"))
            result["remoteMeta"] = {
                "topicCounts": meta.get("topicCounts"),
                "lastSyncAt": meta.get("lastSyncAt"),
                "lastSyncAtText": _iso((meta.get("lastSyncAt") or 0) / 1000) if meta.get("lastSyncAt") else None,
                "lastSyncMessage": meta.get("lastSyncMessage"),
                "riskUntil": meta.get("riskUntil"),
                "riskUntilText": _iso((meta.get("riskUntil") or 0) / 1000) if meta.get("riskUntil") else None,
                "riskStrikes": meta.get("riskStrikes"),
                "groups": len(meta.get("groups") or []),
            }
        else:
            result["remoteMeta"] = {"exists": False}
    except Exception as exc:
        result["remoteMeta"] = {"error": str(exc)}
    return result


def build_status(settings, logger: logging.Logger | None = None) -> dict[str, Any]:
    from jt_workbench.scheduler import JOBS, recent_runs

    now = time.time()
    baidu: dict[str, Any]
    try:
        status = baidu_pan.BaiduBackend(settings).status()
        baidu = {
            "configured": bool(status.get("configured")),
            "missing": status.get("missing") or [],
            "authorized": bool(status.get("authorized")),
            "appName": status.get("appName"),
            "rootPath": status.get("rootPath"),
            "accessTokenExpired": bool(status.get("accessTokenExpired")),
            "expiresAt": status.get("expiresAt"),
            "scope": status.get("scope"),
            "authorizedPaths": status.get("authorizedPaths"),
            "lastError": status.get("lastError"),
        }
    except Exception as exc:
        baidu = {"error": str(exc)}

    migration_flags = read_json_file(Path(settings.data_dir) / "migration-state.json")
    if not isinstance(migration_flags, dict):
        migration_flags = None

    jobs = {}
    for name, job in JOBS.items():
        jobs[name] = {
            "label": job.label,
            "minutes": list(job.minutes),
            "hours": list(job.hours) if job.hours else None,
        }

    try:
        netdisk = _zsxq_netdisk_summary(settings)
    except Exception as exc:
        netdisk = {"error": str(exc)}

    return {
        "service": "jt-workbench-worker",
        "version": __version__,
        "pid": os.getpid(),
        "serverTime": _iso(now),
        "startedAt": _iso(RUNTIME.started_at),
        "uptimeSeconds": int(max(0, now - RUNTIME.started_at)),
        "dataDir": str(settings.data_dir),
        "paths": {
            "dbPath": str(settings.db_path),
            "dbExists": Path(settings.db_path).is_file(),
            "legacyDbPath": str(settings.legacy_db_path),
            "legacyDbExists": Path(settings.legacy_db_path).is_file(),
            "tokenPath": str(settings.token_path),
            "tokenExists": Path(settings.token_path).is_file(),
        },
        "config": _config_summary(settings),
        "baidu": baidu,
        "migration": {
            "flags": migration_flags,
            "running": RUNTIME.migration_running,
            "startedAt": _iso(RUNTIME.migration_started_at),
            "finishedAt": _iso(RUNTIME.migration_finished_at),
        },
        "zsxq": {
            "db": _read_worker_db(settings),
            "netdisk": netdisk,
        },
        "scheduler": {
            "jobs": jobs,
            "recentRuns": recent_runs(),
            "actionsRunning": RUNTIME.actions_running(),
            "runLockLocked": _run_lock_is_locked(),
        },
        "logs": {"count": len(RUNTIME.logs.tail(LOGS_COUNT_LIMIT))},
    }


LOGS_COUNT_LIMIT = 10000


def _run_lock_is_locked() -> bool:
    try:
        from jt_workbench.services import zsxq as zsxq_service

        return bool(zsxq_service.RUN_LOCK.locked())
    except Exception:
        return False


def _action_token() -> str:
    return os.environ.get("DEBUG_HTTP_TOKEN", DEFAULT_TOKEN)


def _action_result(name: str, ok: bool, status: int, payload: dict[str, Any]) -> tuple[int, dict[str, Any]]:
    data = {"action": name, "ok": ok, **payload}
    return status, data


def _run_job_action(settings, logger: logging.Logger, job_name: str) -> tuple[int, dict[str, Any]]:
    from jt_workbench.scheduler import execute_job, resolve_job

    try:
        job = resolve_job(job_name)
    except KeyError as exc:
        return _action_result("run", False, HTTPStatus.BAD_REQUEST, {"error": str(exc)})
    action_key = f"job:{job.name}"
    if not RUNTIME.start_action(action_key):
        return _action_result(
            "run", False, HTTPStatus.CONFLICT, {"job": job.name, "message": "该任务正在执行"}
        )

    def worker():
        try:
            execute_job(settings, job, logger)
        finally:
            RUNTIME.finish_action(action_key)

    thread = threading.Thread(target=worker, name=f"debug-job-{job.name}", daemon=True)
    thread.start()
    return _action_result(
        "run", True, HTTPStatus.ACCEPTED, {"job": job.name, "label": job.label, "message": "已异步触发"}
    )


def _reset_risk_action(settings) -> tuple[int, dict[str, Any]]:
    path = Path(settings.db_path)
    if not path.is_file():
        return _action_result("reset-risk", False, HTTPStatus.NOT_FOUND, {"error": "worker 数据库不存在"})
    try:
        conn = sqlite3.connect(str(path), timeout=10)
        try:
            conn.execute(
                "delete from zsxq_job_state where state_key in ('risk_until', 'risk_strikes')"
            )
            conn.commit()
        finally:
            conn.close()
    except sqlite3.Error as exc:
        return _action_result("reset-risk", False, HTTPStatus.INTERNAL_SERVER_ERROR, {"error": str(exc)})
    return _action_result("reset-risk", True, HTTPStatus.OK, {"message": "已清除风控冷却状态"})


def _check_zsxq_action(settings, logger: logging.Logger) -> tuple[int, dict[str, Any]]:
    try:
        cookie = zsxq_netdisk.resolve_cookie(settings, settings)
        summary = _cookie_summary(cookie)
        if not summary.get("hasAccessToken"):
            return _action_result("zsxq-check", False, HTTPStatus.BAD_REQUEST, {"cookie": summary})
        from jt_workbench.services import zsxq as zsxq_service

        client = zsxq_service.ZsxqApiClient(
            cookie,
            retry_count=settings.get("zsxq.risk-retry-count") or 3,
            retry_pause_ms=(settings.get("zsxq.risk-retry-pause-seconds") or 3) * 1000,
            logger=logger,
        )
        groups = client.groups()
        return _action_result(
            "zsxq-check",
            True,
            HTTPStatus.OK,
            {
                "cookie": summary,
                "groupCount": len(groups),
                "groups": [
                    {
                        "groupId": str(group.get("group_id") or ""),
                        "name": group.get("name"),
                        "owner": (group.get("owner") or {}).get("name"),
                    }
                    for group in groups
                ],
            },
        )
    except Exception as exc:
        return _action_result("zsxq-check", False, HTTPStatus.OK, {"error": str(exc)})


class DebugHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, address, handler, settings, logger):
        super().__init__(address, handler)
        self.settings = settings
        self.logger = logger
        self.started_at = time.time()


class DebugHandler(BaseHTTPRequestHandler):
    server_version = f"jt-workbench-debug/{__version__}"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # noqa: A003
        return

    @property
    def settings(self):
        return self.server.settings

    @property
    def logger(self):
        return self.server.logger

    def _send_json(self, status: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload, ensure_ascii=False, indent=2).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _send_text(self, status: int, text: str) -> None:
        body = text.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _check_token(self, query: dict[str, list[str]]) -> bool:
        expected = _action_token()
        if not expected:
            return True
        supplied = (self.headers.get("X-Debug-Token") or "").strip()
        if not supplied:
            supplied = str((query.get("token") or [""])[0]).strip()
        return supplied == expected

    def do_GET(self):  # noqa: N802
        parsed = urlparse(self.path)
        path = parsed.path.rstrip("/") or "/"
        query = parse_qs(parsed.query)
        if path in ("/", "/health"):
            self._send_json(
                HTTPStatus.OK,
                {
                    "ok": True,
                    "service": "jt-workbench-worker",
                    "version": __version__,
                    "time": _iso(time.time()),
                    "uptimeSeconds": int(max(0, time.time() - RUNTIME.started_at)),
                },
            )
            return
        if path in ("/debug", "/status"):
            try:
                self._send_json(HTTPStatus.OK, build_status(self.settings, self.logger))
            except Exception as exc:
                self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": str(exc)})
            return
        if path == "/logs":
            try:
                limit = int((query.get("limit") or ["200"])[0])
            except ValueError:
                limit = 200
            limit = max(1, min(limit, LOG_BUFFER_SIZE))
            self._send_text(HTTPStatus.OK, "\n".join(RUNTIME.logs.tail(limit)) + "\n")
            return
        if path == "/debug/actions":
            self._send_json(
                HTTPStatus.OK,
                {
                    "actions": {
                        "run": "POST /debug/run?job=<job>&token=<token>",
                        "zsxqCheck": "POST /debug/zsxq/check?token=<token>",
                        "resetRisk": "POST /debug/reset-risk?token=<token>",
                    },
                    "tokenRequired": bool(_action_token()),
                },
            )
            return
        self._send_json(HTTPStatus.NOT_FOUND, {"error": "not found", "path": path})

    def do_POST(self):  # noqa: N802
        parsed = urlparse(self.path)
        path = parsed.path.rstrip("/") or "/"
        query = parse_qs(parsed.query)
        if not self._check_token(query):
            self._send_json(HTTPStatus.FORBIDDEN, {"error": "invalid debug token"})
            return
        if path == "/debug/run":
            job_name = str((query.get("job") or ["zsxqSync"])[0]).strip()
            status, payload = _run_job_action(self.settings, self.logger, job_name)
            self._send_json(status, payload)
            return
        if path == "/debug/zsxq/check":
            status, payload = _check_zsxq_action(self.settings, self.logger)
            self._send_json(status, payload)
            return
        if path == "/debug/reset-risk":
            status, payload = _reset_risk_action(self.settings)
            self._send_json(status, payload)
            return
        self._send_json(HTTPStatus.NOT_FOUND, {"error": "not found", "path": path})


def start_debug_server(
    settings,
    logger: logging.Logger,
    *,
    host: str | None = None,
    port: int | None = None,
) -> DebugHTTPServer | None:
    if port is not None:
        listen_port = int(port)
    else:
        raw_port = os.environ.get("DEBUG_HTTP_PORT")
        if raw_port is not None and str(raw_port).strip().lower() in ("", "0", "off", "false", "disable", "disabled"):
            return None
        try:
            listen_port = int(raw_port) if raw_port is not None and str(raw_port).strip() else DEFAULT_PORT
        except (TypeError, ValueError):
            listen_port = DEFAULT_PORT
    listen_host = host or os.environ.get("DEBUG_HTTP_HOST") or "0.0.0.0"
    try:
        server = DebugHTTPServer((listen_host, listen_port), DebugHandler, settings, logger)
    except OSError as exc:
        logger.warning("调试 HTTP 服务启动失败（%s:%s）：%s", listen_host, listen_port, exc)
        return None
    thread = threading.Thread(target=server.serve_forever, name="debug-http", daemon=True)
    thread.start()
    logger.info("调试 HTTP 服务已启动：http://%s:%s/debug", listen_host, listen_port)
    return server
