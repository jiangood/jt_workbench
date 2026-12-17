from __future__ import annotations

import os
from pathlib import Path

from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from sqlalchemy import select

from jt_workbench import jobs as _jobs  # noqa: F401  # 注册定时任务
from jt_workbench import models as _models  # noqa: F401  # 先导入业务模型，注册到 Base.metadata
from jt_workbench.config import register_business_config
from jt_workbench.routers import book, dashboard, exchange, note, reminder, shortterm, stock, zsxq

from open_admin import Settings, create_app, get_settings
from open_admin.models import SysJob

MENU_DIR = Path(__file__).resolve().parent / "menus"


def _cleanup_legacy_jobs(app) -> None:
    with app.state.session_factory() as db:
        legacy = db.execute(
            select(SysJob).where(
                (SysJob.job_key.in_(("jt.mailSelfTest", "jt.zsxqBackfill")))
                | (
                    SysJob.job_class
                    == "com.jt.workbench.modules.job.ZsxqBackfillJob"
                )
            )
        ).scalars().all()
        for job in legacy:
            db.delete(job)
        short_job = db.execute(select(SysJob).where(SysJob.job_key == "jt.shortScan")).scalars().first()
        if short_job is not None and short_job.cron == "0 10 15 ? * MON-FRI":
            short_job.cron = "0 40 15 ? * MON-FRI"
            short_job.name = "短线形态扫描（兜底）"
        db.commit()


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
    if settings.menu_dir is None:
        settings = settings.model_copy(update={"menu_dir": MENU_DIR})
    app = create_app(settings)
    for router in (
        book.router,
        dashboard.router,
        exchange.router,
        note.router,
        reminder.router,
        shortterm.router,
        stock.router,
        zsxq.router,
    ):
        app.include_router(router, prefix="/api")
    _cleanup_legacy_jobs(app)
    _mount_spa(app)
    return app
