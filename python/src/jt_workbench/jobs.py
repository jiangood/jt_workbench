from __future__ import annotations

from open_admin import JobContext, JobResult, register_job
from jt_workbench.services import backup as backup_service
from jt_workbench.services import zsxq as zsxq_service

from jt_workbench.services import reminder as reminder_service
from jt_workbench.services import shortterm as shortterm_service


@register_job(
    label="提醒扫描",
    key="jt.reminderScan",
    default_cron="0 0/10 * * * ?",
    default_enabled=True,
)
class ReminderScanJob:
    def execute(self, ctx: JobContext) -> JobResult:
        return reminder_service.scan(ctx.db, ctx.settings, ctx.logger)


@register_job(
    label="短线形态扫描（兜底）",
    key="jt.shortScan",
    default_cron="0 40 15 ? * *",
    default_enabled=True,
)
class ShortScanJob:
    def execute(self, ctx: JobContext) -> JobResult:
        state = shortterm_service.run_scan_now(ctx.db.get_bind() and _session_factory(ctx.db))
        if state.get("running"):
            return JobResult.skip("扫描已在进行中，跳过本轮")
        message = state.get("message") or ""
        if message.startswith("扫描失败"):
            ctx.logger.warning(message)
            return JobResult.fail(message)
        ctx.logger.info(message)
        return JobResult.ok(message)


def _session_factory(db):
    return _SessionFactory(db.get_bind())


from sqlalchemy.orm import sessionmaker as _sessionmaker  # noqa: E402


def _SessionFactory(bind):  # noqa: N802
    return _sessionmaker(bind=bind, autoflush=False, expire_on_commit=False)


@register_job(
    label="知识星球同步",
    key="jt.zsxqSync",
    default_cron="0 0/30 * * * ?",
    default_enabled=True,
)
class ZsxqSyncJob:
    def execute(self, ctx: JobContext) -> JobResult:
        message = zsxq_service.sync_all(ctx.settings, _session_factory(ctx.db), ctx.logger)
        if message.startswith("__SKIP__:"):
            return JobResult.skip(message[len("__SKIP__:"):])
        if message.startswith("触发知识星球风控"):
            return JobResult.fail(message)
        return JobResult.ok(message)


@register_job(
    label="知识星球评论回填",
    key="jt.zsxqCommentBackfill",
    default_cron="0 10,40 * * * ?",
    default_enabled=True,
)
class ZsxqCommentBackfillJob:
    def execute(self, ctx: JobContext) -> JobResult:
        message = zsxq_service.backfill_comments_job(ctx.settings, _session_factory(ctx.db), ctx.logger)
        if message.startswith("__SKIP__:"):
            return JobResult.skip(message[len("__SKIP__:"):])
        return JobResult.ok(message)


@register_job(
    label="数据库备份",
    key="jt.dbBackup",
    default_cron="0 0 3 * * ?",
    default_enabled=True,
)
class DbBackupJob:
    def execute(self, ctx: JobContext) -> JobResult:
        return backup_service.backup_database(ctx.settings, ctx.db, ctx.logger)
