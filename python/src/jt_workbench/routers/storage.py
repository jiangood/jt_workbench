from __future__ import annotations

import secrets
import threading
import time
from urllib.parse import urlencode

from fastapi import APIRouter, Depends, Request

from fastapi.responses import RedirectResponse

from open_admin import BusinessException, DbSession, get_current_user, ok, require_perm
from jt_workbench.services import object_storage, storage_config, storage_migration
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

@router.get("/migration/status")
def migration_status(request: Request, _perm=Depends(require_perm("sys-config:read"))):
    settings = request.app.state.settings
    mode = storage_config.load_runtime_storage_config(settings).migration_mode
    baidu = BaiduBackend(settings).status()
    snap = storage_migration.snapshot()
    snap["migrationMode"] = mode
    snap["backendType"] = object_storage.backend_type(settings)
    snap["baiduAuthorized"] = bool(baidu.get("authorized"))
    return ok(snap)

@router.post("/migration/cleanup-legacy")
async def migration_cleanup_legacy(request: Request, db: DbSession, _perm=Depends(require_perm("sys-config:update"))):
    """清理已迁移成功的S3冗余对象（默认dry-run）。危险操作：仅按授权范围执行。"""
    settings = request.app.state.settings
    payload = await request.json() if request.headers.get("content-type") else {}
    payload = payload if isinstance(payload, dict) else {}
    mode = str(payload.get("mode") or "dry-run").strip().lower()
    prefixes = payload.get("prefixes") if isinstance(payload.get("prefixes"), list) else None
    include_note = bool(payload.get("includeNoteSysfileRefs", True))
    if mode == "delete" and str(payload.get("confirm") or "") != "DELETE_LEGACY_S3":
        raise BusinessException("删除模式需要 confirm=DELETE_LEGACY_S3")
    result = storage_migration.cleanup_legacy_s3(settings, db, mode=mode, prefixes=prefixes, include_note_sysfile_refs=include_note)
    return ok(result)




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
