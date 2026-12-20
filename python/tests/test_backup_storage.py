from __future__ import annotations

import io
import zipfile

import httpx
import pytest
from open_admin.core.config_specs import ConfigService
from open_admin.core.files import delete_physical, save_physical

from jt_workbench.services import backup as backup_service
from jt_workbench.services import baidu_pan
from test_music_baidu_storage import FakeBaidu, _build_client, _set_token


@pytest.fixture
def fake_baidu(monkeypatch, tmp_path):
    fake = FakeBaidu()
    monkeypatch.setenv("SYS_STORAGE_BACKEND", "BAIDU")
    monkeypatch.setenv("SYS_FILE_BAIDU_APP_KEY", "test-app-key")
    monkeypatch.setenv("SYS_FILE_BAIDU_SECRET_KEY", "test-secret-key")
    monkeypatch.setenv("SYS_FILE_BAIDU_APP_NAME", "music-test-app")
    monkeypatch.setenv("SYS_FILE_BAIDU_REDIRECT_URI", "https://jt.example.com/api/storage/baidu/oauth/callback")
    monkeypatch.setenv("SYS_FILE_BAIDU_CACHE_MAX_MB", "32")
    monkeypatch.setattr(baidu_pan, "_HTTP_TRANSPORT", httpx.MockTransport(fake.handler))
    baidu_pan._ensured_dirs.clear()
    yield fake
    monkeypatch.setattr(baidu_pan, "_HTTP_TRANSPORT", None)
    baidu_pan._ensured_dirs.clear()


class _Logger:
    def __init__(self):
        self.lines = []

    def info(self, message):
        self.lines.append(message)

    def warn(self, message):
        self.lines.append(message)

    warning = warn

    def error(self, message):
        self.lines.append(message)


def test_backup_uses_baidu_storage_and_cleanup(fake_baidu, tmp_path):
    app, client = _build_client(tmp_path)
    try:
        settings = app.state.settings
        _set_token(client)
        old_remote = "/apps/music-test-app/数据库备份/jt-workbench-19990101-000000.zip"
        fake_baidu.dirs.add("/apps/music-test-app/数据库备份")
        fake_baidu.files[old_remote] = b"old-backup"
        with app.state.session_factory() as db:
            config = ConfigService(db, settings)
            config.update({"backup.keep-count": 1})
            db.commit()
        with app.state.session_factory() as db:
            result = backup_service.backup_database(settings, db, _Logger())
            assert result.status == "SUCCESS"
            assert "baidu:数据库备份/" in (result.message or "")
        new_keys = [key for key in fake_baidu.files if key.startswith("/apps/music-test-app/数据库备份/jt-workbench-") and key != old_remote]
        assert len(new_keys) == 1
        payload = fake_baidu.files[new_keys[0]]
        with zipfile.ZipFile(io.BytesIO(payload)) as zf:
            assert len(zf.namelist()) == 1 and zf.namelist()[0].endswith(".db")
        # keep-count=1 保留最新备份并清理旧备份
        assert old_remote not in fake_baidu.files
    finally:
        client.__exit__(None, None, None)


def test_migrate_legacy_backups_to_baidu(fake_baidu, tmp_path):
    app, client = _build_client(tmp_path)
    try:
        settings = app.state.settings
        _set_token(client)
        old_key = "private/db-backup/jt-workbench-20260101-030000.zip"
        save_physical(settings, old_key, b"legacy-backup-zip")
        summary = backup_service.migrate_legacy_backups(settings, _Logger(), delete_source=True)
        assert "成功 1" in summary
        remote = "/apps/music-test-app/数据库备份/jt-workbench-20260101-030000.zip"
        assert fake_baidu.files[remote] == b"legacy-backup-zip"
        delete_physical(settings, old_key)
        again = backup_service.migrate_legacy_backups(settings, _Logger())
        assert "没有需要迁移" in again
    finally:
        client.__exit__(None, None, None)
