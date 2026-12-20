from __future__ import annotations

import os
from dataclasses import dataclass
from typing import Any

_SESSION_FACTORY: Any = None

KEYS = (
    "storage.store-type",
    "storage.migration-mode",
    "storage.baidu.app-key",
    "storage.baidu.secret-key",
    "storage.baidu.app-name",
    "storage.baidu.redirect-uri",
    "storage.baidu.cache-dir",
    "storage.baidu.cache-max-mb",
)

TOKEN_KEYS = (
    "storage.baidu.access-token",
    "storage.baidu.refresh-token",
    "storage.baidu.token-expires-at",
    "storage.baidu.token-scope",
    "storage.baidu.authorized-paths",
    "storage.baidu.token-error",
)

_ENV_NAMES = {
    "storage.store-type": "SYS_STORAGE_BACKEND",
    "storage.migration-mode": "SYS_STORAGE_MIGRATION_MODE",
    "storage.baidu.app-key": "SYS_FILE_BAIDU_APP_KEY",
    "storage.baidu.secret-key": "SYS_FILE_BAIDU_SECRET_KEY",
    "storage.baidu.app-name": "SYS_FILE_BAIDU_APP_NAME",
    "storage.baidu.redirect-uri": "SYS_FILE_BAIDU_REDIRECT_URI",
    "storage.baidu.cache-dir": "SYS_FILE_BAIDU_CACHE_DIR",
    "storage.baidu.cache-max-mb": "SYS_FILE_BAIDU_CACHE_MAX_MB",
}

_LEGACY_ENV_NAMES = {
    "storage.store-type": ("SYS_MUSIC_STORE_TYPE",),
}

_DEFAULTS: dict[str, Any] = {
    "storage.store-type": "LEGACY",
    "storage.migration-mode": "AUTO",
    "storage.baidu.app-key": "",
    "storage.baidu.secret-key": "",
    "storage.baidu.app-name": "",
    "storage.baidu.redirect-uri": "",
    "storage.baidu.cache-dir": "",
    "storage.baidu.cache-max-mb": 2048,
}


@dataclass(frozen=True)
class RuntimeStorageConfig:
    store_type: str
    migration_mode: str
    baidu_app_key: str
    baidu_secret_key: str
    baidu_app_name: str
    baidu_redirect_uri: str
    baidu_cache_dir: str
    baidu_cache_max_mb: int


def set_session_factory(factory: Any) -> None:
    global _SESSION_FACTORY
    _SESSION_FACTORY = factory


def clear_session_factory() -> None:
    global _SESSION_FACTORY
    _SESSION_FACTORY = None


def _db_overrides(settings, keys: tuple[str, ...] = KEYS) -> dict[str, Any]:
    factory = _SESSION_FACTORY
    if factory is None:
        return {}
    try:
        from open_admin.core.config_specs import ConfigService

        with factory() as db:
            service = ConfigService(db, settings)
            return {key: service.get(key) for key in keys if service.is_overridden(key)}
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
            if not env_value:
                for legacy_name in _LEGACY_ENV_NAMES.get(key, ()):
                    env_value = (os.environ.get(legacy_name) or "").strip()
                    if env_value:
                        break
            if env_value:
                value = env_value
        if value is None or (isinstance(value, str) and not value.strip()):
            value = _DEFAULTS[key]
        resolved[key] = value

    store_type = str(resolved["storage.store-type"] or "LEGACY").strip().upper()
    if store_type != "BAIDU":
        store_type = "LEGACY"
    migration_mode = str(resolved.get("storage.migration-mode") or "AUTO").strip().upper()
    # 已下线客户端直连迁移：历史配置 CLIENT 统一按服务端自动迁移处理
    if migration_mode == "CLIENT":
        migration_mode = "AUTO"
    if migration_mode not in {"AUTO", "OFF"}:
        migration_mode = "AUTO"
    try:
        cache_max_mb = max(0, int(resolved["storage.baidu.cache-max-mb"]))
    except (TypeError, ValueError):
        cache_max_mb = 2048
    return RuntimeStorageConfig(
        store_type=store_type,
        migration_mode=migration_mode,
        baidu_app_key=str(resolved["storage.baidu.app-key"] or "").strip(),
        baidu_secret_key=str(resolved["storage.baidu.secret-key"] or "").strip(),
        baidu_app_name=str(resolved["storage.baidu.app-name"] or "").strip().strip("/"),
        baidu_redirect_uri=str(resolved["storage.baidu.redirect-uri"] or "").strip(),
        baidu_cache_dir=str(resolved["storage.baidu.cache-dir"] or "").strip(),
        baidu_cache_max_mb=cache_max_mb,
    )


def load_baidu_token(settings) -> dict[str, Any] | None:
    values = _db_overrides(settings, TOKEN_KEYS)
    if not values:
        return None
    access_token = str(values.get("storage.baidu.access-token") or "").strip()
    refresh_token = str(values.get("storage.baidu.refresh-token") or "").strip()
    if not access_token and not refresh_token:
        return None
    try:
        expires_at = float(values.get("storage.baidu.token-expires-at") or 0)
    except (TypeError, ValueError):
        expires_at = 0.0
    authorized_paths = values.get("storage.baidu.authorized-paths") or []
    if isinstance(authorized_paths, str):
        authorized_paths = [p.strip() for p in authorized_paths.split(",") if p.strip()]
    return {
        "app_key": None,
        "access_token": access_token or None,
        "refresh_token": refresh_token or None,
        "expires_at": expires_at,
        "scope": values.get("storage.baidu.token-scope") or None,
        "authorized_paths": list(authorized_paths) if isinstance(authorized_paths, list) else [],
        "revoked": False,
    }


def load_token_error(settings) -> str | None:
    values = _db_overrides(settings, ("storage.baidu.token-error",))
    error = str(values.get("storage.baidu.token-error") or "").strip()
    return error or None


def _require_factory():
    factory = _SESSION_FACTORY
    if factory is None:
        from open_admin import BusinessException

        raise BusinessException("存储配置会话不可用，请通过后台完成百度网盘授权")
    return factory


def save_baidu_token(settings, data: dict[str, Any]) -> None:
    from open_admin.core.config_specs import ConfigService

    factory = _require_factory()
    try:
        expires_at = int(float(data.get("expires_at") or 0))
    except (TypeError, ValueError):
        expires_at = 0
    authorized_paths = data.get("authorized_paths") or []
    if not isinstance(authorized_paths, list):
        authorized_paths = []
    values: dict[str, Any] = {
        "storage.baidu.access-token": str(data.get("access_token") or ""),
        "storage.baidu.refresh-token": str(data.get("refresh_token") or ""),
        "storage.baidu.token-expires-at": expires_at,
        "storage.baidu.token-scope": str(data.get("scope") or ""),
        "storage.baidu.authorized-paths": [str(p) for p in authorized_paths if str(p).strip()],
        "storage.baidu.token-error": "",
    }
    with factory() as db:
        service = ConfigService(db, settings)
        service.update(values)
        db.commit()


def clear_baidu_token(settings, reason: str | None = None) -> None:
    from open_admin.core.config_specs import ConfigService

    factory = _require_factory()
    with factory() as db:
        service = ConfigService(db, settings)
        service.reset([key for key in TOKEN_KEYS if key != "storage.baidu.token-error"])
        service.update({"storage.baidu.token-error": reason or ""})
        db.commit()
