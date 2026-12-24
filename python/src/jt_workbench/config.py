from __future__ import annotations

import logging
import os
import sqlite3
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from jt_workbench.netdisk_paths import REMINDERS_SIDECAR, STOCKS_SIDECAR
from jt_workbench.util import parse_config_value, read_json_file, write_json_atomic

logger = logging.getLogger("jt_workbench.config")

LEGACY_TOKEN_KEYS = (
    "storage.baidu.access-token",
    "storage.baidu.refresh-token",
    "storage.baidu.token-expires-at",
    "storage.baidu.token-scope",
    "storage.baidu.authorized-paths",
    "storage.baidu.token-error",
)

DEFAULTS: dict[str, Any] = {
    "storage.baidu.app-key": "",
    "storage.baidu.secret-key": "",
    "storage.baidu.app-name": "个人工作台",
    "storage.baidu.cache-max-mb": 2048,
    "zsxq.head-pages": 2,
    "zsxq.page-pause-seconds": 8,
    "zsxq.topic-pause-seconds": 3,
    "zsxq.risk-retry-count": 3,
    "zsxq.risk-retry-pause-seconds": 3,
    "zsxq.refresh-old-comments": True,
    "zsxq.image-backfill-batch": 10,
    "zsxq.comment-backfill-batch": 10,
    "zsxq.file-backfill-batch": 20,
    "zsxq.file-meta-backfill-batch": 20000,
    "zsxq.column-article-backfill-batch": 200,
    "zsxq.column-sync-interval-hours": 24,
    "zsxq.risk-cooldown-minutes": 240,
    "zsxq.delete-check-batch": 5,
    "zsxq.backfill-enabled": True,
    "zsxq.backfill-time-budget-seconds": 300,
    "email.provider": "",
    "email.username": "",
    "email.password": "",
    "email.from-name": "",
    "email.default-to": [],
    "email.proxy": "",
}

_ENV_MAP = {
    "storage.baidu.app-key": ("BAIDU_APP_KEY", "SYS_FILE_BAIDU_APP_KEY"),
    "storage.baidu.secret-key": ("BAIDU_SECRET_KEY", "SYS_FILE_BAIDU_SECRET_KEY"),
    "storage.baidu.app-name": ("BAIDU_APP_NAME", "SYS_FILE_BAIDU_APP_NAME"),
    "storage.baidu.cache-max-mb": ("BAIDU_CACHE_MAX_MB", "SYS_FILE_BAIDU_CACHE_MAX_MB"),
    "zsxq.head-pages": ("ZSXQ_HEAD_PAGES",),
    "zsxq.page-pause-seconds": ("ZSXQ_PAGE_PAUSE_SECONDS",),
    "zsxq.topic-pause-seconds": ("ZSXQ_TOPIC_PAUSE_SECONDS",),
    "zsxq.risk-retry-count": ("ZSXQ_RISK_RETRY_COUNT",),
    "zsxq.risk-retry-pause-seconds": ("ZSXQ_RISK_RETRY_PAUSE_SECONDS",),
    "zsxq.refresh-old-comments": ("ZSXQ_REFRESH_OLD_COMMENTS",),
    "zsxq.image-backfill-batch": ("ZSXQ_IMAGE_BACKFILL_BATCH",),
    "zsxq.comment-backfill-batch": ("ZSXQ_COMMENT_BACKFILL_BATCH",),
    "zsxq.file-backfill-batch": ("ZSXQ_FILE_BACKFILL_BATCH",),
    "zsxq.file-meta-backfill-batch": ("ZSXQ_FILE_META_BACKFILL_BATCH",),
    "zsxq.column-article-backfill-batch": ("ZSXQ_COLUMN_ARTICLE_BACKFILL_BATCH",),
    "zsxq.column-sync-interval-hours": ("ZSXQ_COLUMN_SYNC_INTERVAL_HOURS",),
    "zsxq.risk-cooldown-minutes": ("ZSXQ_RISK_COOLDOWN_MINUTES",),
    "zsxq.delete-check-batch": ("ZSXQ_DELETE_CHECK_BATCH",),
    "zsxq.backfill-enabled": ("ZSXQ_BACKFILL_ENABLED",),
    "zsxq.backfill-time-budget-seconds": ("ZSXQ_BACKFILL_TIME_BUDGET_SECONDS",),
    "email.provider": ("EMAIL_PROVIDER",),
    "email.username": ("SMTP_USERNAME", "EMAIL_USERNAME"),
    "email.password": ("SMTP_PASSWORD", "EMAIL_PASSWORD"),
    "email.from-name": ("SMTP_FROM_NAME", "EMAIL_FROM_NAME"),
    "email.default-to": ("SMTP_TO", "EMAIL_DEFAULT_TO"),
    "zsxq.cookie": ("ZSXQ_COOKIE",),
}


@dataclass
class Settings:
    data_dir: Path
    legacy_db_path: Path
    db_path: Path
    config_path: Path
    token_path: Path
    cache_dir: Path
    config: dict[str, Any] = field(default_factory=dict)
    token: dict[str, Any] | None = None
    reminder_sidecar: str = REMINDERS_SIDECAR
    stocks_sidecar: str = STOCKS_SIDECAR
    session_factory: Any = None

    def get(self, key: str, default: Any = None) -> Any:
        if key in self.config and self.config[key] is not None:
            return self.config[key]
        if key in DEFAULTS:
            return DEFAULTS[key]
        return default

    def get_string(self, key: str) -> str | None:
        value = self.get(key)
        if value is None:
            return None
        return str(value)

    def get_bool(self, key: str) -> bool:
        value = self.get(key)
        if isinstance(value, bool):
            return value
        if isinstance(value, (int, float)):
            return bool(value)
        return str(value or "").strip().lower() in {"1", "true", "yes", "on"}

    def get_int(self, key: str, default: int = 0) -> int:
        try:
            value = self.get(key)
            if value is None or value == "":
                return default
            return int(value)
        except (TypeError, ValueError):
            return default


def _legacy_config_values(legacy_db: Path) -> dict[str, Any]:
    if not legacy_db.is_file():
        return {}
    try:
        conn = sqlite3.connect(f"file:{legacy_db}?mode=ro", uri=True)
    except sqlite3.Error:
        return {}
    try:
        rows = conn.execute("select config_key, config_value from sys_config").fetchall()
    except sqlite3.Error:
        return {}
    finally:
        conn.close()
    values: dict[str, Any] = {}
    for key, raw in rows:
        if not key:
            continue
        values[str(key)] = parse_config_value(raw)
    return values


def _import_legacy_files(settings: Settings) -> None:
    """首次启动时从旧 open-admin SQLite 导入配置与百度令牌（只读旧库，幂等）。"""
    legacy = settings.legacy_db_path
    if not legacy.is_file():
        return
    need_config = not settings.config_path.is_file()
    need_token = not settings.token_path.is_file()
    if not need_config and not need_token:
        return
    values = _legacy_config_values(legacy)
    if not values:
        return
    if need_config:
        config_values = {k: v for k, v in values.items() if k not in LEGACY_TOKEN_KEYS}
        write_json_atomic(settings.config_path, config_values, private=True)
        logger.info("已从旧数据库导入 %d 项配置到 %s", len(config_values), settings.config_path)
    if need_token:
        access = str(values.get("storage.baidu.access-token") or "").strip()
        refresh = str(values.get("storage.baidu.refresh-token") or "").strip()
        if access or refresh:
            try:
                expires_at = float(values.get("storage.baidu.token-expires-at") or 0)
            except (TypeError, ValueError):
                expires_at = 0.0
            paths = values.get("storage.baidu.authorized-paths") or []
            if isinstance(paths, str):
                paths = [p.strip() for p in paths.split(",") if p.strip()]
            token = {
                "app_key": str(values.get("storage.baidu.app-key") or "").strip(),
                "access_token": access,
                "refresh_token": refresh,
                "expires_at": expires_at,
                "scope": values.get("storage.baidu.token-scope") or None,
                "authorized_paths": paths if isinstance(paths, list) else [],
                "revoked": False,
                "updated_at": 0,
            }
            write_json_atomic(settings.token_path, token, private=True)
            logger.info("已从旧数据库导入百度网盘授权令牌到 %s", settings.token_path)


def _read_config_file(path: Path) -> dict[str, Any]:
    data = read_json_file(path)
    return data if isinstance(data, dict) else {}


def _coerce_env(key: str, raw: str) -> Any:
    default = DEFAULTS.get(key)
    if isinstance(default, bool):
        return raw.lower() in {"1", "true", "yes", "on"}
    if isinstance(default, int):
        try:
            return int(raw)
        except ValueError:
            return default
    if isinstance(default, list):
        return [p.strip() for p in raw.replace(";", ",").split(",") if p.strip()]
    return raw


def _apply_env(values: dict[str, Any]) -> dict[str, Any]:
    result = dict(values)
    for key, names in _ENV_MAP.items():
        for name in names:
            raw = os.environ.get(name)
            if raw is not None and raw.strip() != "":
                result[key] = _coerce_env(key, raw.strip())
                break
    # 自定义 SMTP 主机：优先于旧 provider 配置
    smtp_host = (os.environ.get("SMTP_HOST") or "").strip()
    if smtp_host:
        result["email.host"] = smtp_host
        result["email.port"] = int((os.environ.get("SMTP_PORT") or "465").strip() or 465)
        result["email.ssl"] = (os.environ.get("SMTP_SSL") or str(result["email.port"] == 465)).strip().lower() in {
            "1",
            "true",
            "yes",
            "on",
        }
        result["email.starttls"] = (os.environ.get("SMTP_STARTTLS") or "").strip().lower() in {
            "1",
            "true",
            "yes",
            "on",
        }
    smtp_to = os.environ.get("SMTP_TO") or os.environ.get("EMAIL_DEFAULT_TO")
    if smtp_to is not None and smtp_to.strip():
        result["email.default-to"] = [p.strip() for p in smtp_to.replace(";", ",").split(",") if p.strip()]
    elif isinstance(result.get("email.default-to"), str):
        result["email.default-to"] = [
            p.strip() for p in result["email.default-to"].replace(";", ",").split(",") if p.strip()
        ]
    return result


def load_token_file(settings: Settings) -> dict[str, Any] | None:
    if settings.token is not None:
        return settings.token
    data = read_json_file(settings.token_path)
    if isinstance(data, dict):
        settings.token = data
        return data
    access = (os.environ.get("BAIDU_ACCESS_TOKEN") or "").strip()
    refresh = (os.environ.get("BAIDU_REFRESH_TOKEN") or "").strip()
    if access or refresh:
        try:
            expires_at = float(os.environ.get("BAIDU_TOKEN_EXPIRES_AT") or 0)
        except ValueError:
            expires_at = 0.0
        data = {
            "app_key": settings.get_string("storage.baidu.app-key") or "",
            "access_token": access,
            "refresh_token": refresh,
            "expires_at": expires_at,
            "scope": None,
            "authorized_paths": [],
            "revoked": False,
            "updated_at": 0,
        }
        settings.token = data
        return data
    return None


def save_baidu_token(settings: Settings, data: dict[str, Any]) -> None:
    token = {
        "app_key": data.get("app_key") or settings.get_string("storage.baidu.app-key") or "",
        "access_token": str(data.get("access_token") or ""),
        "refresh_token": data.get("refresh_token") or None,
        "expires_at": data.get("expires_at") or 0,
        "scope": data.get("scope") or None,
        "authorized_paths": data.get("authorized_paths") or [],
        "revoked": bool(data.get("revoked")),
        "updated_at": data.get("updated_at") or 0,
    }
    settings.token = token
    write_json_atomic(settings.token_path, token, private=True)


def clear_baidu_token(settings: Settings, reason: str | None = None) -> None:
    settings.token = None
    try:
        settings.token_path.unlink()
    except OSError:
        pass
    if reason:
        logger.warning("百度网盘授权已清除：%s", reason)


def load_baidu_token(settings: Settings) -> dict[str, Any] | None:
    return load_token_file(settings)


def load_token_error(settings: Settings) -> str | None:
    value = os.environ.get("BAIDU_TOKEN_ERROR")
    return value.strip() if value and value.strip() else None


def load_settings(data_dir: str | Path | None = None) -> Settings:
    base = Path(data_dir or os.environ.get("SYS_DATA_DIR") or os.environ.get("WORKER_DATA_DIR") or "/data")
    base.mkdir(parents=True, exist_ok=True)
    legacy_db = Path(os.environ.get("LEGACY_DB_PATH") or (base / "open-admin.db"))
    settings = Settings(
        data_dir=base,
        legacy_db_path=legacy_db,
        db_path=Path(os.environ.get("WORKER_DB_PATH") or (base / "worker.db")),
        config_path=base / "worker-config.json",
        token_path=base / "baidu-token.json",
        cache_dir=base / "baidu-cache",
        reminder_sidecar=os.environ.get("REMINDER_SIDECAR") or REMINDERS_SIDECAR,
        stocks_sidecar=os.environ.get("STOCK_SIDECAR") or STOCKS_SIDECAR,
    )
    _import_legacy_files(settings)
    values = _read_config_file(settings.config_path)
    values = _apply_env(values)
    if values.get("email.username") and not values.get("email.password") and os.environ.get("SMTP_PASSWORD"):
        values["email.password"] = os.environ["SMTP_PASSWORD"]
    settings.config = values
    load_token_file(settings)
    return settings


def save_config_values(settings: Settings, updates: dict[str, Any]) -> None:
    current = _read_config_file(settings.config_path)
    current.update(updates)
    write_json_atomic(settings.config_path, current, private=True)
    settings.config.update(updates)
