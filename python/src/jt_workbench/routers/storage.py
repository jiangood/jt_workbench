from __future__ import annotations

import secrets
import threading
import time
from urllib.parse import urlencode

from fastapi import APIRouter, Depends, Request, Response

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


@router.post("/migration/next")
async def migration_next(request: Request, db: DbSession, _perm=Depends(require_perm("sys-config:update"))):
    settings = request.app.state.settings
    payload = await request.json() if request.headers.get("content-type") else {}
    payload = payload if isinstance(payload, dict) else {}
    try:
        limit = max(1, min(int(payload.get("limit") or 100), 200))
    except (TypeError, ValueError):
        limit = 100
    exclude = payload.get("exclude") if isinstance(payload.get("exclude"), list) else []
    return ok(storage_migration.next_tasks(settings, db, limit=limit, exclude_targets=exclude))


@router.post("/migration/complete")
async def migration_complete(request: Request, db: DbSession, _perm=Depends(require_perm("sys-config:update"))):
    settings = request.app.state.settings
    payload = await request.json() if request.headers.get("content-type") else {}
    payload = payload if isinstance(payload, dict) else {}
    return ok(storage_migration.complete_task(settings, db, payload))


@router.post("/migration/token")
def migration_token(request: Request, _perm=Depends(require_perm("sys-config:update"))):
    settings = request.app.state.settings
    return ok(storage_migration.token_info(settings))


@router.get("/migration/download")
def migration_download(request: Request, key: str = "", _perm=Depends(require_perm("sys-config:update"))):
    settings = request.app.state.settings
    object_key = str(key or "").strip()
    if not object_key or object_storage.is_baidu_key(object_key):
        return Response(status_code=404)
    try:
        data = object_storage.read_object(settings, object_key)
    except Exception:
        return Response(status_code=404)
    total = len(data)
    headers = {"Accept-Ranges": "bytes"}
    range_header = (request.headers.get("range") or "").strip()
    if range_header.lower().startswith("bytes="):
        spec = range_header[6:].split(",", 1)[0].strip()
        start_text, _, end_text = spec.partition("-")
        try:
            if start_text:
                start = max(0, int(start_text))
                end = int(end_text) if end_text else total - 1
            else:
                suffix = int(end_text)
                start = max(0, total - suffix)
                end = total - 1
        except (TypeError, ValueError):
            return Response(status_code=416, headers={"Content-Range": f"bytes */{total}"})
        if start >= total or end < start:
            return Response(status_code=416, headers={"Content-Range": f"bytes */{total}"})
        end = min(end, total - 1)
        payload = data[start:end + 1]
        headers["Content-Range"] = f"bytes {start}-{end}/{total}"
        headers["Content-Length"] = str(len(payload))
        return Response(content=payload, status_code=206, media_type="application/octet-stream", headers=headers)
    headers["Content-Length"] = str(total)
    return Response(content=data, media_type="application/octet-stream", headers=headers)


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
