from __future__ import annotations

import os
from dataclasses import dataclass
from typing import Any

_SESSION_FACTORY: Any = None

KEYS = (
    "storage.music-store-type",
    "storage.baidu.app-key",
    "storage.baidu.secret-key",
    "storage.baidu.app-name",
    "storage.baidu.redirect-uri",
    "storage.baidu.token-file",
    "storage.baidu.cache-dir",
    "storage.baidu.cache-max-mb",
)

_ENV_NAMES = {
    "storage.music-store-type": "SYS_MUSIC_STORE_TYPE",
    "storage.baidu.app-key": "SYS_FILE_BAIDU_APP_KEY",
    "storage.baidu.secret-key": "SYS_FILE_BAIDU_SECRET_KEY",
    "storage.baidu.app-name": "SYS_FILE_BAIDU_APP_NAME",
    "storage.baidu.redirect-uri": "SYS_FILE_BAIDU_REDIRECT_URI",
    "storage.baidu.token-file": "SYS_FILE_BAIDU_TOKEN_FILE",
    "storage.baidu.cache-dir": "SYS_FILE_BAIDU_CACHE_DIR",
    "storage.baidu.cache-max-mb": "SYS_FILE_BAIDU_CACHE_MAX_MB",
}

_DEFAULTS: dict[str, Any] = {
    "storage.music-store-type": "LEGACY",
    "storage.baidu.app-key": "",
    "storage.baidu.secret-key": "",
    "storage.baidu.app-name": "",
    "storage.baidu.redirect-uri": "",
    "storage.baidu.token-file": "",
    "storage.baidu.cache-dir": "",
    "storage.baidu.cache-max-mb": 2048,
}


@dataclass(frozen=True)
class RuntimeStorageConfig:
    music_store_type: str
    baidu_app_key: str
    baidu_secret_key: str
    baidu_app_name: str
    baidu_redirect_uri: str
    baidu_token_file: str
    baidu_cache_dir: str
    baidu_cache_max_mb: int


def set_session_factory(factory: Any) -> None:
    global _SESSION_FACTORY
    _SESSION_FACTORY = factory


def clear_session_factory() -> None:
    global _SESSION_FACTORY
    _SESSION_FACTORY = None


def _db_overrides(settings) -> dict[str, Any]:
    factory = _SESSION_FACTORY
    if factory is None:
        return {}
    try:
        from open_admin.core.config_specs import ConfigService

        with factory() as db:
            service = ConfigService(db, settings)
            return {key: service.get(key) for key in KEYS if service.is_overridden(key)}
    except Exception:
        return {}


def load_runtime_storage_config(settings) -> RuntimeStorageConfig:
    db_values = _db_overrides(settings)
    resolved: dict[str, Any] = {}
    for key in KEYS:
        value = db_values.get(key)
        if value is None or (isinstance(value, str) and not value.strip()):
            env_name = _ENV_NAMES.get(key)
            env_value = (os.environ.get(env_name) or "").strip() if env_name else ""
            if env_value:
                value = env_value
        if value is None or (isinstance(value, str) and not value.strip()):
            value = _DEFAULTS[key]
        resolved[key] = value

    store_type = str(resolved["storage.music-store-type"] or "LEGACY").strip().upper()
    if store_type != "BAIDU":
        store_type = "LEGACY"
    try:
        cache_max_mb = max(0, int(resolved["storage.baidu.cache-max-mb"]))
    except (TypeError, ValueError):
        cache_max_mb = 2048
    return RuntimeStorageConfig(
        music_store_type=store_type,
        baidu_app_key=str(resolved["storage.baidu.app-key"] or "").strip(),
        baidu_secret_key=str(resolved["storage.baidu.secret-key"] or "").strip(),
        baidu_app_name=str(resolved["storage.baidu.app-name"] or "").strip().strip("/"),
        baidu_redirect_uri=str(resolved["storage.baidu.redirect-uri"] or "").strip(),
        baidu_token_file=str(resolved["storage.baidu.token-file"] or "").strip(),
        baidu_cache_dir=str(resolved["storage.baidu.cache-dir"] or "").strip(),
        baidu_cache_max_mb=cache_max_mb,
    )
