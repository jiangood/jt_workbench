from __future__ import annotations

import logging
import os
import threading
import time
from pathlib import Path

from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from sqlalchemy import select

from jt_workbench import jobs as _jobs  # noqa: F401  # 注册定时任务
from jt_workbench import models as _models  # noqa: F401  # 先导入业务模型，注册到 Base.metadata
from jt_workbench.config import register_business_config
from jt_workbench.routers import book, dashboard, exchange, music, netdisk, note, reminder, shortterm, stock, storage, zsxq
from jt_workbench.services import storage_config as _storage_config

from open_admin import Settings, create_app, get_settings
from open_admin.models import SysJob

def _default_resources_dir() -> Path | None:
    source_resources = Path(__file__).resolve().parents[3] / "resources"
    if source_resources.is_dir():
        return source_resources
    cwd_resources = Path.cwd() / "resources"
    return cwd_resources if cwd_resources.is_dir() else None


JOB_CLASS_REMAP = {
    "jt.reminderScan": "jt_workbench.jobs.ReminderScanJob",
    "jt.shortScan": "jt_workbench.jobs.ShortScanJob",
    "jt.dbBackup": "jt_workbench.jobs.DbBackupJob",
}


def _cleanup_legacy_jobs(app) -> None:
    with app.state.session_factory() as db:
        jobs = db.execute(select(SysJob)).scalars().all()
        for job in jobs:
            job_class = job.job_class or ""
            if job.job_key in ("jt.mailSelfTest", "jt.zsxqBackfill", "jt.zsxqSync", "jt.zsxqCommentBackfill") or job_class in (
                "com.jt.workbench.modules.job.ZsxqBackfillJob",
                "com.jt.workbench.modules.job.ZsxqSyncJob",
                "com.jt.workbench.modules.job.ZsxqCommentBackfillJob",
                "jt_workbench.jobs.ZsxqSyncJob",
                "jt_workbench.jobs.ZsxqCommentBackfillJob",
                "com.jt.workbench.modules.job.MailSelfTestJobCleanup",
            ):
                db.delete(job)
                continue
            if job_class.startswith("io.github.jiangood.openadmin."):
                db.delete(job)
                continue
            if job.job_key in JOB_CLASS_REMAP:
                if job_class != JOB_CLASS_REMAP[job.job_key]:
                    job.job_class = JOB_CLASS_REMAP[job.job_key]
            elif job_class.startswith("com.jt.workbench.modules.job."):
                # 已下线功能的遗留任务（资讯/RSS/质量标注等）：Python 端无对应实现，删除避免调度报错
                db.delete(job)
                continue
            if job.job_key == "jt.shortScan" and job.cron == "0 10 15 ? * MON-FRI":
                job.cron = "0 40 15 ? * MON-FRI"
                job.name = "短线形态扫描（兜底）"
        db.commit()


def _start_note_storage_migration(app) -> None:
    """百度网盘已配置并授权时，后台自动把历史笔记/知识星球文件从旧存储迁移到网盘（幂等）。"""
    settings = app.state.settings
    try:
        from jt_workbench.services import note_migration, object_storage, storage_config, storage_migration, zsxq_migration
        from jt_workbench.services.baidu_pan import BaiduBackend

        if object_storage.backend_type(settings) != "BAIDU":
            storage_migration.reset()
            storage_migration.update_phase("note", status="skipped", message="当前存储后端不是百度网盘")
            return
        cfg = storage_config.load_runtime_storage_config(settings)
        if cfg.migration_mode != "AUTO":
            storage_migration.reset()
            storage_migration.update_phase("note", status="skipped", message=f"迁移模式为 {cfg.migration_mode}，未启动自动迁移")
            return
        if not BaiduBackend(settings).status().get("authorized"):
            storage_migration.reset()
            storage_migration.update_phase("note", status="skipped", message="百度网盘未授权，等待授权后重启或手动迁移")
            return
        if note_migration.is_migrating() or zsxq_migration.is_migrating():
            return
    except Exception:
        return
    session_factory = app.state.session_factory
    logger = logging.getLogger(__name__)
    storage_migration.start(cfg.migration_mode)

    def _progress(payload):
        phase = str((payload or {}).get("phase") or "unknown")
        storage_migration.set_phase(phase, status=str((payload or {}).get("status") or "running"))
        storage_migration.update_phase(phase, **{k: v for k, v in (payload or {}).items() if k != "phase"})

    def worker():
        last_error = None
        try:
            with session_factory() as db:
                storage_migration.set_phase("note", status="running", message="正在扫描/迁移笔记文件")
                message = note_migration.migrate_legacy_note_files(settings, db, logger, progress=_progress)
                logger.info(message)
        except Exception as exc:
            last_error = str(exc)
            storage_migration.update_phase("note", status="error", message=f"自动迁移笔记失败：{exc}")
            logger.exception("自动迁移笔记文件到百度网盘失败")
        try:
            from jt_workbench.services import backup as backup_service

            storage_migration.set_phase("backup", status="running", message="正在扫描/迁移数据库备份")
            message = backup_service.migrate_legacy_backups(settings, logger, progress=_progress)
            logger.info(message)
        except Exception as exc:
            last_error = str(exc)
            storage_migration.update_phase("backup", status="error", message=f"自动迁移数据库备份失败：{exc}")
            logger.exception("自动迁移数据库备份到百度网盘失败")
        try:
            with session_factory() as db:
                storage_migration.set_phase("zsxq", status="running", message="正在扫描/迁移知识星球文件")
                message = zsxq_migration.migrate_legacy_zsxq_storage(settings, db, logger, progress=_progress)
                logger.info(message)
        except Exception as exc:
            last_error = str(exc)
            storage_migration.update_phase("zsxq", status="error", message=f"自动迁移知识星球失败：{exc}")
            logger.exception("自动迁移知识星球文件到百度网盘失败")
        snap = storage_migration.snapshot()
        phases = snap.get("phases") or {}
        failed = sum(int((phases.get(k) or {}).get("failed") or 0) for k in ("note", "backup", "zsxq"))
        migrated = sum(int((phases.get(k) or {}).get("migrated") or 0) for k in ("note", "backup", "zsxq"))
        skipped = sum(int((phases.get(k) or {}).get("skipped") or 0) for k in ("note", "backup", "zsxq"))
        summary = f"自动迁移结束：迁移 {migrated}，跳过 {skipped}，失败 {failed}"
        storage_migration.finish(summary, error=last_error)

    threading.Thread(target=worker, name="storage-migrate", daemon=True).start()


def _start_note_netdisk_export(app) -> None:
    """百度网盘已配置并授权时，后台把所有笔记导出为网盘「笔记」目录（Markdown + 索引）。"""
    settings = app.state.settings
    try:
        from jt_workbench.services import note_netdisk, object_storage
        from jt_workbench.services.baidu_pan import BaiduBackend

        if object_storage.backend_type(settings) != "BAIDU":
            return
        if not BaiduBackend(settings).status().get("authorized"):
            return
    except Exception:
        return
    session_factory = app.state.session_factory
    logger = logging.getLogger(__name__)

    def worker():
        try:
            with session_factory() as db:
                imported = note_netdisk.import_all(settings, db)
                db.commit()
                result = note_netdisk.sync_all(settings, db)
                db.commit()
                logger.info("自动同步笔记到百度网盘完成：import=%s export=%s", imported, result)
        except Exception:
            logger.exception("自动同步笔记到百度网盘失败")

    threading.Thread(target=worker, name="note-netdisk-sync", daemon=True).start()



def _start_zsxq_netdisk_export(app) -> None:
    """百度网盘已配置并授权时，后台把服务端已有 Cookie 与知识星球数据迁移到网盘共享 JSON。"""
    settings = app.state.settings
    try:
        from jt_workbench.services import zsxq_netdisk
        from jt_workbench.services.baidu_pan import BaiduBackend

        status = BaiduBackend(settings).status()
        if not (status.get("configured") and status.get("authorized")):
            return
    except Exception:
        return
    session_factory = app.state.session_factory
    logger = logging.getLogger(__name__)

    def worker():
        try:
            from open_admin.core.config_specs import ConfigService
            from jt_workbench.models import ZsxqJobState

            with session_factory() as db:
                if db.get(ZsxqJobState, "netdisk_migrated_at") is not None:
                    return
                config = ConfigService(db, settings)
                cookie = (config.get_string("zsxq.cookie") or "").strip()
                if cookie:
                    zsxq_netdisk.seed_cookie(settings, cookie)
                result = zsxq_netdisk.export_topics(
                    settings,
                    db,
                    group_ids=None,
                    message="服务端已迁移知识星球数据到网盘",
                    logger=logger,
                )
                if not result.get("error") and not result.get("skipped"):
                    mark = ZsxqJobState(state_key="netdisk_migrated_at", long_value=int(time.time() * 1000))
                    db.add(mark)
                db.commit()
                logger.info("自动迁移知识星球数据到网盘完成：%s", result)
        except Exception:
            logger.exception("自动迁移知识星球数据到网盘失败")

    threading.Thread(target=worker, name="zsxq-netdisk-sync", daemon=True).start()


def _mount_spa(app) -> None:
    configured = os.environ.get("JT_WEB_DIST")
    if configured:
        dist = Path(configured)
    else:
        container_dist = Path("/app/static")
        local_dist = Path(__file__).resolve().parents[3] / "web" / "dist"
        dist = container_dist if container_dist.is_dir() else local_dist
    if not dist.is_dir():
        return
    root = dist.resolve()
    assets = root / "assets"
    if assets.is_dir():
        app.mount("/assets", StaticFiles(directory=str(assets)), name="spa-assets")

    @app.get("/{full_path:path}", include_in_schema=False)
    def spa_static(full_path: str):
        if full_path == "api" or full_path.startswith("api/"):
            return JSONResponse(status_code=404, content={"success": False, "code": 404, "message": "接口不存在"})
        if full_path:
            candidate = (root / full_path).resolve()
            if str(candidate).startswith(str(root) + os.sep) and candidate.is_file():
                return FileResponse(candidate)
        index = root / "index.html"
        if index.is_file():
            return FileResponse(index, headers={"Cache-Control": "no-cache, no-store, must-revalidate"})
        return JSONResponse(status_code=404, content={"success": False, "code": 404, "message": "页面不存在"})


def build_app(settings: Settings | None = None):
    register_business_config()
    settings = settings or get_settings()
    if settings.resources_dir is None:
        resources_dir = _default_resources_dir()
        if resources_dir is not None:
            settings = settings.model_copy(update={"resources_dir": resources_dir})
    app = create_app(settings)
    _storage_config.set_session_factory(app.state.session_factory)
    try:
        from jt_workbench.services.book_progress import migrate_legacy_progress

        with app.state.session_factory() as _migration_db:
            migrate_legacy_progress(_migration_db, settings)
            _migration_db.commit()
    except Exception:
        logging.getLogger(__name__).exception("旧书籍阅读进度迁移/旧表清理失败")
    for router in (
        storage.public_router,
        book.router,
        dashboard.router,
        exchange.router,
        music.router,
        netdisk.router,
        note.router,
        reminder.router,
        shortterm.router,
        stock.router,
        storage.router,
        zsxq.router,
    ):
        app.include_router(router, prefix="/api")
    _cleanup_legacy_jobs(app)
    _mount_spa(app)
    _start_note_storage_migration(app)
    _start_note_netdisk_export(app)
    _start_zsxq_netdisk_export(app)
    return app
