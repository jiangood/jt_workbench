from __future__ import annotations

import secrets
import threading
import time
from urllib.parse import urlencode

from fastapi import APIRouter, Depends, Request
from fastapi.responses import RedirectResponse

from open_admin import BusinessException, get_current_user, ok, require_perm
from open_admin.core.tasklog import TaskLogContext, finish_task, start_task
from open_admin.models import uuid7
from jt_workbench.services import object_storage, storage_config, storage_paths
from jt_workbench.services.baidu_pan import BaiduBackend

router = APIRouter(prefix="/storage", dependencies=[Depends(get_current_user)])
public_router = APIRouter(prefix="/storage")

_STATE_TTL_SECONDS = 600
_states: dict[str, tuple[float, str | None]] = {}
_states_lock = threading.Lock()


def _register_state(user_id: str | None) -> str:
    state = secrets.token_urlsafe(24)
    now = time.time()
    with _states_lock:
        for key in [k for k, (expires, _uid) in _states.items() if expires <= now]:
            _states.pop(key, None)
        _states[state] = (now + _STATE_TTL_SECONDS, user_id)
    return state


def _consume_state(state: str | None) -> bool:
    if not state:
        return False
    with _states_lock:
        item = _states.pop(state, None)
    if item is None:
        return False
    expires, _user_id = item
    return expires > time.time()


@router.get("/baidu/status")
def baidu_status(request: Request, _perm=Depends(require_perm("sys-config:read"))):
    settings = request.app.state.settings
    status = BaiduBackend(settings).status()
    status["authorized"] = bool(status.get("authorized"))
    return ok(status)


@router.post("/baidu/authorize")
def baidu_authorize(request: Request, _perm=Depends(require_perm("sys-config:update"))):
    settings = request.app.state.settings
    backend = BaiduBackend(settings)
    user = getattr(request.state, "user", None)
    state = _register_state(getattr(user, "id", None))
    url = backend.authorization_url(state)
    return ok({"url": url, "state": state})


@router.post("/baidu/clear")
def baidu_clear(request: Request, _perm=Depends(require_perm("sys-config:update"))):
    storage_config.clear_baidu_token(request.app.state.settings, None)
    return ok(msg="已清除百度网盘授权令牌")


@public_router.get("/baidu/oauth/callback")
def baidu_oauth_callback(
    request: Request,
    code: str | None = None,
    state: str | None = None,
    error: str | None = None,
    error_description: str | None = None,
):
    if not _consume_state(state):
        query = urlencode({"baidu": "error", "message": "授权状态已失效，请返回重试"})
        return RedirectResponse(f"/system/config?{query}", status_code=302)
    if error:
        message = error_description or error or "用户取消授权"
        query = urlencode({"baidu": "error", "message": message[:200]})
        return RedirectResponse(f"/system/config?{query}", status_code=302)
    if not code:
        query = urlencode({"baidu": "error", "message": "未收到授权码"})
        return RedirectResponse(f"/system/config?{query}", status_code=302)
    settings = request.app.state.settings
    try:
        BaiduBackend(settings).exchange_code(code)
    except BusinessException as exc:
        query = urlencode({"baidu": "error", "message": str(exc)[:200]})
        return RedirectResponse(f"/system/config?{query}", status_code=302)
    except Exception:
        query = urlencode({"baidu": "error", "message": "授权失败，请稍后重试"})
        return RedirectResponse(f"/system/config?{query}", status_code=302)
    query = urlencode({"baidu": "ok"})
    return RedirectResponse(f"/system/config?{query}", status_code=302)


@router.post("/reorganize")
def reorganize(request: Request, _perm=Depends(require_perm("sys-config:update"))):
    """旧百度路径（命名空间/baidu/uuid/编码文件名）整理为 中文目录/中文文件名。"""
    settings = request.app.state.settings
    if object_storage.backend_type(settings) != "BAIDU":
        raise BusinessException("请先将「系统参数 → 存储设置 → 默认存储后端」切换为 BAIDU")
    if storage_paths.is_running():
        raise BusinessException("已有存储路径整理任务在执行")
    log_id = uuid7()
    factory = request.app.state.session_factory
    with factory() as db:
        start_task(db, log_id, "storage-reorganize", "整理百度网盘存储路径", "sys-config:update")
        db.commit()

    def worker():
        with factory() as db:
            logger = TaskLogContext(settings, db, log_id)
            try:
                storage_paths.reorganize_baidu_paths(settings, db, logger)
                finish_task(db, log_id, True)
                db.commit()
            except Exception as exc:
                try:
                    db.rollback()
                except Exception:
                    pass
                finish_task(db, log_id, False, str(exc))
                db.commit()

    threading.Thread(target=worker, name=f"storage-reorg-{log_id[:6]}", daemon=True).start()
    return ok({"logId": log_id}, msg="已开始整理百度网盘存储路径，可在后台任务中查看进度")
