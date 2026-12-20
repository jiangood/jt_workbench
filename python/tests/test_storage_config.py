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


def test_migration_status_snapshot():
    from jt_workbench.services import storage_migration

    storage_migration.reset()
    storage_migration.start("AUTO")
    storage_migration.set_phase("note", status="running", message="扫描笔记")
    storage_migration.update_phase("note", total=3, processed=1, migrated=1, skipped=0, failed=0)
    snap = storage_migration.snapshot()
    assert snap["running"] is True
    assert snap["phase"] == "note"
    assert snap["phases"]["note"]["processed"] == 1
    assert snap["phases"]["note"]["total"] == 3
    storage_migration.finish("done")
    snap2 = storage_migration.snapshot()
    assert snap2["running"] is False
    assert snap2["message"] == "done"
