from __future__ import annotations

from datetime import datetime

from jt_workbench.scheduler import JOBS, Scheduler, is_due, resolve_job
from jt_workbench.models import init_database
from jt_workbench.config import load_settings
from conftest import Logger


def _moment(hour: int, minute: int) -> datetime:
    return datetime(2026, 12, 23, hour, minute, 0)


def test_schedule_minutes():
    assert is_due(JOBS["zsxqSync"], _moment(10, 0)) is True
    assert is_due(JOBS["zsxqSync"], _moment(10, 15)) is True
    assert is_due(JOBS["zsxqSync"], _moment(10, 30)) is True
    assert is_due(JOBS["zsxqSync"], _moment(10, 45)) is True
    assert is_due(JOBS["zsxqSync"], _moment(10, 10)) is False
    assert is_due(JOBS["zsxqCommentBackfill"], _moment(10, 5)) is True
    assert is_due(JOBS["zsxqCommentBackfill"], _moment(10, 35)) is True
    assert is_due(JOBS["zsxqCommentBackfill"], _moment(10, 10)) is False
    assert is_due(JOBS["zsxqBackfill"], _moment(10, 20)) is True
    assert is_due(JOBS["reminderScan"], _moment(10, 0)) is True
    assert is_due(JOBS["reminderScan"], _moment(10, 5)) is False


def test_resolve_job_aliases():
    assert resolve_job("zsxq-sync").name == "zsxqSync"
    assert resolve_job("zsxq-backfill").name == "zsxqBackfill"
    assert resolve_job("reminder").name == "reminderScan"


def test_scheduler_runs_slot_once(monkeypatch, tmp_path):
    monkeypatch.setenv("SYS_DATA_DIR", str(tmp_path))
    settings = load_settings(tmp_path)
    init_database(settings)
    calls: list[str] = []

    from jt_workbench.scheduler import JobDef

    def runner(settings_arg, logger):
        calls.append("run")
        return "ok"

    jobs = {"manual": JobDef("manual", "手动任务", (0,), runner)}
    scheduler = Scheduler(settings, Logger(), jobs=jobs)
    try:
        moment = _moment(10, 0)
        started = scheduler.tick(moment)
        assert started == ["manual"]
        # 等待异步执行结束
        import time as _time

        for _ in range(100):
            if calls:
                break
            _time.sleep(0.01)
        assert len(calls) == 1
    finally:
        scheduler.stop()
