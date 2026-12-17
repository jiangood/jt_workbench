from __future__ import annotations

from open_admin import JobResult
from open_admin.core.config_specs import ConfigService
from open_admin.core.files import read_physical
from open_admin.models import SysJob
from sqlalchemy import select
from jt_workbench.services import backup as backup_service


def test_sqlite_backup_job(app):
    settings = app.state.settings
    with app.state.session_factory() as db:
        result = backup_service.backup_database(settings, db, _Logger())
        assert result.status == "SUCCESS"
        assert "备份完成" in (result.message or "")
        config = ConfigService(db, settings)
        assert config.get("backup.keep-count") == 14
    backup_dir = settings.upload_dir / "private" / "db-backup"
    files = list(backup_dir.glob("jt-workbench-*.zip"))
    assert len(files) == 1
    data = read_physical(settings, "private/db-backup/" + files[0].name)
    assert data[:2] == b"PK"


def test_cleanup_legacy_jobs(app):
    with app.state.session_factory() as db:
        db.add(SysJob(name="旧邮件自测", job_key="jt.mailSelfTest", job_class="x", enabled=True))
        db.add(SysJob(name="Java 框架任务", job_key="io.github.jiangood.openadmin.modules.system.job.CleanTempFileJob", job_class="io.github.jiangood.openadmin.modules.system.job.CleanTempFileJob", enabled=True))
        db.add(SysJob(name="旧资讯任务", job_key="jt.rssFetch", job_class="com.jt.workbench.modules.job.RssFetchJob", enabled=True))
        sync_job = db.execute(select(SysJob).where(SysJob.job_key == "jt.zsxqSync")).scalars().first()
        if sync_job is None:
            sync_job = SysJob(name="知识星球同步", job_key="jt.zsxqSync", enabled=True)
            db.add(sync_job)
        sync_job.job_class = "com.jt.workbench.modules.job.ZsxqSyncJob"
        short = db.execute(select(SysJob).where(SysJob.job_key == "jt.shortScan")).scalars().first()
        if short is None:
            short = SysJob(name="短线形态扫描（兜底）", job_key="jt.shortScan", job_class="y", enabled=True)
            db.add(short)
        short.cron = "0 10 15 ? * MON-FRI"
        db.commit()
    from jt_workbench.main import _cleanup_legacy_jobs

    _cleanup_legacy_jobs(app)
    with app.state.session_factory() as db:
        legacy = db.execute(select(SysJob).where(SysJob.job_key == "jt.mailSelfTest")).scalars().first()
        assert legacy is None
        short = db.execute(select(SysJob).where(SysJob.job_key == "jt.shortScan")).scalars().first()
        assert short.cron == "0 40 15 ? * MON-FRI"
        assert db.execute(select(SysJob).where(SysJob.job_key == "io.github.jiangood.openadmin.modules.system.job.CleanTempFileJob")).scalars().first() is None
        assert db.execute(select(SysJob).where(SysJob.job_key == "jt.zsxqSync")).scalars().first().job_class == "jt_workbench.jobs.ZsxqSyncJob"
        assert db.execute(select(SysJob).where(SysJob.job_key == "jt.rssFetch")).scalars().first() is None


def test_reminder_scan_job_without_mail(app):
    settings = app.state.settings
    with app.state.session_factory() as db:
        from jt_workbench.services import reminder as reminder_service

        result = reminder_service.scan(db, settings, _Logger())
        assert isinstance(result, JobResult)
        assert result.status == "SKIPPED"


class _Logger:
    def __init__(self):
        self.lines = []

    def info(self, msg):
        self.lines.append(msg)

    def warn(self, msg):
        self.lines.append(msg)

    warning = warn

    def error(self, msg):
        self.lines.append(msg)

    def exception(self, msg, exc=None):
        self.lines.append(msg)
