from __future__ import annotations

from pathlib import Path

from jt_workbench import jobs as _jobs  # noqa: F401  # 注册定时任务
from jt_workbench import models as _models  # noqa: F401  # 先导入业务模型，注册到 Base.metadata
from jt_workbench.config import register_business_config
from jt_workbench.routers import dashboard, exchange, note, reminder, stock

from open_admin import Settings, create_app, get_settings

MENU_DIR = Path(__file__).resolve().parent / "menus"


def build_app(settings: Settings | None = None):
    register_business_config()
    settings = settings or get_settings()
    if settings.menu_dir is None:
        settings = settings.model_copy(update={"menu_dir": MENU_DIR})
    app = create_app(settings)
    for router in (dashboard.router, exchange.router, note.router, reminder.router, stock.router):
        app.include_router(router, prefix="/api")
    return app

