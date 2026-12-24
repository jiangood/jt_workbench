from __future__ import annotations

import logging
import threading
from dataclasses import dataclass
from datetime import datetime
from typing import Callable
from zoneinfo import ZoneInfo

from jt_workbench.services import reminder as reminder_service
from jt_workbench.services import zsxq as zsxq_service

SHANGHAI = ZoneInfo("Asia/Shanghai")


@dataclass(frozen=True)
class JobDef:
    name: str
    label: str
    minutes: tuple[int, ...]
    runner: Callable[[object, logging.Logger], str]
    hours: tuple[int, ...] | None = None


def _run_zsxq_sync(settings, logger) -> str:
    return zsxq_service.sync_all(settings, settings.session_factory, logger)


def _run_zsxq_comment_backfill(settings, logger) -> str:
    return zsxq_service.backfill_comments_job(settings, settings.session_factory, logger)


def _run_zsxq_backfill(settings, logger) -> str:
    return zsxq_service.backfill_all(settings, settings.session_factory, logger)


def _run_reminder_scan(settings, logger) -> str:
    return reminder_service.scan(settings, logger)


JOBS: dict[str, JobDef] = {
    "zsxqSync": JobDef("zsxqSync", "知识星球同步", (0, 15, 30, 45), _run_zsxq_sync),
    "zsxqCommentBackfill": JobDef(
        "zsxqCommentBackfill", "知识星球评论回填", (10, 40), _run_zsxq_comment_backfill
    ),
    "zsxqBackfill": JobDef("zsxqBackfill", "知识星球历史回填", (20,), _run_zsxq_backfill),
    "reminderScan": JobDef(
        "reminderScan", "提醒邮件扫描", (0, 10, 20, 30, 40, 50), _run_reminder_scan
    ),
}

ALIASES = {
    "zsxq-sync": "zsxqSync",
    "zsxq_sync": "zsxqSync",
    "zsxq-comments": "zsxqCommentBackfill",
    "zsxq-backfill": "zsxqBackfill",
    "zsxq_comments": "zsxqCommentBackfill",
    "zsxq-comment-backfill": "zsxqCommentBackfill",
    "zsxq_backfill": "zsxqBackfill",
    "reminder": "reminderScan",
    "reminder-scan": "reminderScan",
}


def resolve_job(name: str) -> JobDef:
    key = ALIASES.get(name, name)
    if key not in JOBS:
        raise KeyError(f"未知任务：{name}，可用任务：{', '.join(JOBS)}")
    return JOBS[key]


def is_due(job: JobDef, moment: datetime, settings=None) -> bool:
    if job.name == "zsxqBackfill" and settings is not None:
        if not settings.get_bool("zsxq.backfill-enabled"):
            return False
    if job.hours is not None and moment.hour not in job.hours:
        return False
    return moment.minute in job.minutes


def execute_job(settings, job: JobDef, logger: logging.Logger) -> str:
    try:
        message = job.runner(settings, logger)
    except Exception as exc:
        logger.exception("%s 执行异常：%s", job.label, exc)
        return f"执行异常：{exc}"
    text = str(message or "").strip()
    if text.startswith("__SKIP__:"):
        text = text[len("__SKIP__:"):]
        logger.info("%s 跳过：%s", job.label, text)
    else:
        logger.info("%s 完成：%s", job.label, text)
    return text


class Scheduler:
    def __init__(self, settings, logger: logging.Logger, jobs: dict[str, JobDef] | None = None):
        self.settings = settings
        self.logger = logger
        self.jobs = jobs or JOBS
        self.stop_event = threading.Event()
        self._running: set[str] = set()
        self._lock = threading.Lock()
        self._slots: dict[str, str] = {}

    def tick(self, moment: datetime | None = None) -> list[str]:
        current = moment or datetime.now(SHANGHAI)
        slot = current.strftime("%Y%m%d%H%M")
        started: list[str] = []
        for name, job in self.jobs.items():
            if not is_due(job, current, self.settings):
                continue
            with self._lock:
                if self._slots.get(name) == slot or name in self._running:
                    continue
                self._slots[name] = slot
                self._running.add(name)
            started.append(name)
            threading.Thread(
                target=self._run_async,
                args=(job,),
                name=f"job-{job.name}",
                daemon=True,
            ).start()
        return started

    def _run_async(self, job: JobDef) -> None:
        try:
            execute_job(self.settings, job, self.logger)
        finally:
            with self._lock:
                self._running.discard(job.name)

    def stop(self) -> None:
        self.stop_event.set()

    def run_forever(self) -> None:
        self.logger.info("worker 已启动，任务：%s", ", ".join(self.jobs))
        while not self.stop_event.is_set():
            self.tick()
            self.stop_event.wait(5.0)
        self.logger.info("worker 已停止")
