from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from open_admin import Settings
from open_admin.core.utils import encode_web_password
from jt_workbench.main import build_app


@pytest.fixture
def app(tmp_path):
    settings = Settings(data_dir=tmp_path, job_enable=False, debug=True)
    return build_app(settings)


@pytest.fixture
def client(app):
    with TestClient(app) as test_client:
        password = app.state.initial_admin_password
        if password:
            resp = test_client.post(
                "/api/auth/login",
                json={"username": "admin", "password": encode_web_password(password)},
            )
            assert resp.json()["success"] is True
            assert test_client.post(
                "/api/user-center/update-pwd", json={"newPassword": "Admin@1234"}
            ).json()["success"] is True
        resp = test_client.post(
            "/api/auth/login",
            json={"username": "admin", "password": encode_web_password("Admin@1234")},
        )
        assert resp.json()["success"] is True
        yield test_client
