from __future__ import annotations

import httpx
import pytest

from jt_workbench.config import load_settings, save_baidu_token
from jt_workbench.models import init_database
from jt_workbench.services import baidu_pan
from fake_baidu import FakeBaidu


@pytest.fixture
def fake_baidu(monkeypatch):
    fake = FakeBaidu()
    monkeypatch.setenv("BAIDU_APP_KEY", "test-app-key")
    monkeypatch.setenv("BAIDU_SECRET_KEY", "test-secret-key")
    monkeypatch.setenv("BAIDU_APP_NAME", "music-test-app")
    monkeypatch.setattr(baidu_pan, "_HTTP_TRANSPORT", httpx.MockTransport(fake.handler))
    baidu_pan._ensured_dirs.clear()
    yield fake
    monkeypatch.setattr(baidu_pan, "_HTTP_TRANSPORT", None)
    baidu_pan._ensured_dirs.clear()


@pytest.fixture
def settings(tmp_path, fake_baidu, monkeypatch):
    monkeypatch.setenv("SYS_DATA_DIR", str(tmp_path))
    monkeypatch.delenv("LEGACY_DB_PATH", raising=False)
    settings = load_settings(tmp_path)
    save_baidu_token(
        settings,
        {
            "app_key": "test-app-key",
            "access_token": "access-1",
            "refresh_token": "refresh-1",
            "expires_at": 9999999999,
            "scope": "basic netdisk",
            "authorized_paths": [],
            "updated_at": 1,
        },
    )
    init_database(settings)
    return settings


class Logger:
    def __init__(self):
        self.lines: list[str] = []

    def info(self, msg, *args):
        self.lines.append(msg % args if args else str(msg))

    def warning(self, msg, *args):
        self.lines.append(msg % args if args else str(msg))

    warn = warning

    def error(self, msg, *args):
        self.lines.append(msg % args if args else str(msg))

    def exception(self, msg, *args):
        self.lines.append(msg % args if args else str(msg))
