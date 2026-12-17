from __future__ import annotations

from open_admin import JobContext, JobResult, register_job

from jt_workbench.services import reminder as reminder_service


@register_job(
    label="提醒扫描",
    key="jt.reminderScan",
    default_cron="0 0/10 * * * ?",
    default_enabled=True,
)
class ReminderScanJob:
    def execute(self, ctx: JobContext) -> JobResult:
        return reminder_service.scan(ctx.db, ctx.settings, ctx.logger)
