from __future__ import annotations

import json
import threading

import httpx

from jt_workbench import debug_http
from jt_workbench.scheduler import JobDef, execute_job, recent_runs
from conftest import Logger


def _serve(settings):
    server = debug_http.DebugHTTPServer(("127.0.0.1", 0), debug_http.DebugHandler, settings, Logger())
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server


def test_debug_http_status_logs_and_actions(settings, monkeypatch):
    server = _serve(settings)
    base = f"http://127.0.0.1:{server.server_address[1]}"
    try:
        with httpx.Client(timeout=5.0) as client:
            health = client.get(base + "/health")
            assert health.status_code == 200
            assert health.json()["service"] == "jt-workbench-worker"

            status = client.get(base + "/debug")
            assert status.status_code == 200
            data = status.json()
            assert data["paths"]["dbExists"] is True
            assert data["config"]["localCookie"]["present"] is False
            assert "zsxqSync" in data["scheduler"]["jobs"]

            action = client.post(base + "/debug/run?job=zsxqSync", headers={"X-Debug-Token": "wrong"})
            assert action.status_code == 403

            actions = client.get(base + "/debug/actions")
            assert actions.json()["tokenRequired"] is True

            reset = client.post(base + "/debug/reset-risk?token=jt-workbench-debug")
            assert reset.status_code == 200
            assert reset.json()["ok"] is True

            logs = client.get(base + "/logs?limit=10")
            assert logs.status_code == 200
    finally:
        server.shutdown()
        server.server_close()


def test_execute_job_records_recent_runs(settings):
    job = JobDef("debugTest", "调试任务", (0,), lambda _settings, _logger: "__SKIP__:测试跳过")
    message = execute_job(settings, job, Logger())
    assert message == "测试跳过"
    last = recent_runs(1)[-1]
    assert last["job"] == "debugTest"
    assert last["status"] == "skipped"
    assert last["message"] == "测试跳过"


def test_debug_status_masks_cookie(settings, monkeypatch):
    settings.config["zsxq.cookie"] = "zsxq_access_token=super-secret; other=1"
    monkeypatch.setenv("DEBUG_HTTP_PORT", "off")
    assert debug_http.start_debug_server(settings, Logger()) is None
    status = debug_http.build_status(settings)
    summary = status["config"]["localCookie"]
    assert summary["present"] is True
    assert summary["hasAccessToken"] is True
    assert "super-secret" not in json.dumps(status)


def test_memory_log_redacts_tokens():
    handler = debug_http.MemoryLogHandler()
    import logging

    record = logging.LogRecord(
        "httpx",
        logging.WARNING,
        __file__,
        1,
        "GET https://example.test/file?access_token=secret123&method=list",
        (),
        None,
    )
    handler.emit(record)
    text = "\n".join(handler.tail(10))
    assert "secret123" not in text
    assert "access_token=***" in text
