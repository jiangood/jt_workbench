from __future__ import annotations

from types import SimpleNamespace

from jt_workbench.services import storage_config


def test_migration_mode_defaults_to_server_auto(monkeypatch):
    monkeypatch.delenv("SYS_STORAGE_MIGRATION_MODE", raising=False)
    monkeypatch.setattr(storage_config, "_SESSION_FACTORY", None)
    settings = SimpleNamespace()

    assert storage_config.load_runtime_storage_config(settings).migration_mode == "AUTO"

    # 已下线的客户端迁移配置统一回退为服务端自动迁移
    monkeypatch.setenv("SYS_STORAGE_MIGRATION_MODE", "CLIENT")
    assert storage_config.load_runtime_storage_config(settings).migration_mode == "AUTO"

    monkeypatch.setenv("SYS_STORAGE_MIGRATION_MODE", "OFF")
    assert storage_config.load_runtime_storage_config(settings).migration_mode == "OFF"
