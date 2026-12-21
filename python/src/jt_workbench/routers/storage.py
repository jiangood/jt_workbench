from __future__ import annotations

import secrets
import threading
import time
from urllib.parse import urlencode

from fastapi import APIRouter, Depends, Request
from fastapi.responses import RedirectResponse

from open_admin import BusinessException, DbSession, get_current_user, ok, require_perm
from open_admin.core.security import get_menus, has_permission
from open_admin.core.response import ForbiddenException
from jt_workbench.services import book_library, music_library, netdisk, object_storage, storage_config, storage_migration, upload_session
from jt_workbench.services.baidu_pan import BaiduBackend

router = APIRouter(prefix="/storage", dependencies=[Depends(get_current_user)])
public_router = APIRouter(prefix="/storage")

_STATE_TTL_SECONDS = 600
_states: dict[str, tuple[float, str | None]] = {}
_states_lock = threading.Lock()

_AREA_READ_PERMS = {
    "netdisk": "netdisk:read",
    "music": "music:read",
    "book": "book:read",
}
_AREA_EDIT_PERMS = {
    "netdisk": "netdisk:edit",
    "music": "music:edit",
    "book": "book:edit",
}


def _require_any_perm(request: Request, db: DbSession, codes: tuple[str, ...]):
    user = getattr(request.state, "user", None)
    if user is None:
        raise ForbiddenException()
    menus = get_menus(request)
    if any(has_permission(db, user, menus, code) for code in codes):
        return user
    raise ForbiddenException()


def _resolve_area(payload: dict, *, for_write: bool = False) -> str:
    area = str(payload.get("area") or "").strip().lower()
    if area:
        allowed = _AREA_EDIT_PERMS if for_write else _AREA_READ_PERMS
        if area not in allowed:
            raise BusinessException("不支持的存储区域")
        return area
    key = str(payload.get("key") or "")
    if key.startswith("baidu:音乐/"):
        return "music"
    if key.startswith("baidu:书籍/"):
        return "book"
    if key.startswith("baidu:"):
        return "netdisk"
    raise BusinessException("缺少存储区域参数")


def _resolve_key(settings, payload: dict, *, for_write: bool = False) -> tuple[str, str]:
    area = _resolve_area(payload, for_write=for_write)
    key = str(payload.get("key") or "").strip()
    path = payload.get("path")
    music_id = payload.get("id") if area == "music" else None
    book_id = payload.get("id") if area == "book" else None

    if key:
        # 防止用 key 跨区访问：校验 key 所属区域
        key_area = _resolve_area({"key": key}, for_write=for_write)
        if key_area != area:
            raise BusinessException("存储路径与区域不匹配")
        resolved = key
    elif area == "netdisk":
        resolved = netdisk.object_key(path)
    elif area == "music":
        item = music_library.resolve_item(settings, music_id)
        if item is None or not item.get("r2Key"):
            raise BusinessException("音乐不存在或未上传音频文件")
        resolved = str(item["r2Key"])
    elif area == "book":
        item = book_library.resolve_item(settings, book_id)
        if item is None or not item.get("r2Key"):
            raise BusinessException("书籍不存在")
        resolved = str(item["r2Key"])
    else:
        raise BusinessException("缺少文件标识")

    if not object_storage.is_baidu_key(resolved):
        raise BusinessException("当前文件不在百度网盘存储")
    # 限制在 /apps/<app>/ 沙箱（BaiduBackend 也会校验，这里提前给出清晰错误）
    object_storage.baidu_client(settings)._remote_path(resolved)  # noqa: SLF001
    return area, resolved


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


def _baidu_token_payload(settings, *, force_refresh: bool = False) -> dict:
    if object_storage.backend_type(settings) != "BAIDU":
        return {"supported": False}
    info = object_storage.baidu_token_info(settings, force_refresh=force_refresh)
    backend = object_storage.baidu_client(settings)
    return {
        "supported": True,
        "accessToken": info["accessToken"],
        "expiresAt": info["expiresAt"],
        "appName": backend.cfg.app_name,
        "rootPath": backend.cfg.root_path,
    }


@router.post("/baidu/token")
async def baidu_token(request: Request, db: DbSession):
    """通用百度网盘票据（客户端直连用）；仅返回短期 access_token，不暴露 refresh_token。"""
    _require_any_perm(request, db, ("netdisk:read", "music:read", "book:read"))
    settings = request.app.state.settings
    force = str(request.query_params.get("force") or "").strip().lower() in {"1", "true", "yes"}
    return ok(_baidu_token_payload(settings, force_refresh=force))


@router.post("/baidu/ticket")
async def baidu_ticket(request: Request, db: DbSession):
    """通用百度网盘下载票据（dlink + User-Agent），后端校验权限与路径沙箱。"""
    payload = await request.json() if request.headers.get("content-type") else {}
    payload = payload if isinstance(payload, dict) else {}
    settings = request.app.state.settings
    area, key = _resolve_key(settings, payload, for_write=False)
    _require_any_perm(request, db, (_AREA_READ_PERMS[area],))

    if object_storage.backend_type(settings) != "BAIDU":
        return ok({"supported": False})
    ticket = object_storage.download_ticket(settings, key)
    result = {
        "supported": True,
        "url": ticket["url"],
        "headers": ticket["headers"],
        "size": ticket.get("size"),
        "key": key,
        "area": area,
    }
    if area == "music":
        item = music_library.item_for_key(settings, key)
        result.update({"version": item.get("version"), "filename": item.get("filename"), "id": item.get("id")})
    elif area == "book":
        item = book_library.item_for_key(settings, key)
        if item:
            result.update({"version": item.get("version"), "filename": item.get("filename"), "id": item.get("id")})
    else:
        result["filename"] = key.rsplit("/", 1)[-1]
    return ok(result)


@router.post("/baidu/upload/prepare")
async def baidu_upload_prepare(request: Request, db: DbSession):
    """通用百度网盘直连上传准备：返回分片上传会话与 access_token。"""
    payload = await request.json() if request.headers.get("content-type") else {}
    payload = payload if isinstance(payload, dict) else {}
    settings = request.app.state.settings
    area = _resolve_area(payload, for_write=True)
    _require_any_perm(request, db, (_AREA_EDIT_PERMS[area],))
    if object_storage.backend_type(settings) != "BAIDU":
        return ok({"supported": False})

    filename = str(payload.get("filename") or "").strip()
    if not filename:
        raise BusinessException("缺少文件名")
    try:
        size = int(payload.get("size") or 0)
    except (TypeError, ValueError) as exc:
        raise BusinessException("文件大小无效") from exc
    if size <= 0:
        raise BusinessException("文件不能为空")
    if size > upload_session.max_upload_bytes():
        raise BusinessException("文件超过 4GB 上限")

    target_id = payload.get("id")
    replace_key = None
    overwrite_key = None
    overwrite = bool(payload.get("overwrite"))
    if area == "netdisk":
        netdisk.require_supported(settings)
        dir_path = str(payload.get("dir") or "")
        parent = netdisk.normalize_dir(dir_path)
        name = netdisk.validate_name(filename)
        if parent:
            parent_entry = netdisk.stat_path(settings, parent)
            if parent_entry is None:
                raise BusinessException("目标目录不存在")
            if not parent_entry.get("isDir"):
                raise BusinessException("目标路径不是文件夹")
        target_path = netdisk.join_path(parent, name)
        existing = netdisk.stat_path(settings, target_path)
        if existing is not None:
            if existing.get("isDir"):
                raise BusinessException("已存在同名文件夹")
            if not overwrite:
                raise BusinessException(f"已存在同名文件「{name}」，不允许重复上传，请修改文件名")
        key = netdisk.object_key(target_path)
        replace_key = key if existing is not None else None
        overwrite_key = key if overwrite else None
    elif area == "music":
        music_library.require_supported(settings)
        music_service_safe_ext(filename)
        target = music_library.resolve_item(settings, target_id) if target_id else None
        if target_id and target is None:
            raise BusinessException("音乐不存在")
        replace_key = target.get("r2Key") if target else None
        overwrite_key = replace_key
        key = object_storage.reserve_object_key(settings, "music", filename, overwrite_key=overwrite_key)
    elif area == "book":
        book_library.require_supported(settings)
        if not (filename.lower().endswith(".epub") or filename.lower().endswith(".pdf")):
            raise BusinessException("仅支持 EPUB 或 PDF 文件")
        target = book_library.resolve_item(settings, target_id) if target_id else None
        if target_id and target is None:
            raise BusinessException("书籍不存在")
        replace_key = target.get("r2Key") if target else None
        overwrite_key = replace_key
        key = object_storage.reserve_object_key(settings, "book", filename, overwrite_key=overwrite_key)
    else:
        raise BusinessException("不支持的存储区域")

    user = getattr(request.state, "user", None)
    meta = upload_session.create_session(
        settings,
        getattr(user, "id", None),
        area,
        filename,
        size,
        target_id=target_id,
        overwrite_key=overwrite_key,
        replace_key=replace_key,
        object_key=key,
    )
    info = object_storage.direct_upload_info(settings, key)
    return ok(
        {
            "supported": True,
            "area": area,
            "uploadId": meta["uploadId"],
            "objectName": key,
            "remotePath": info["remotePath"],
            "appName": info["appName"],
            "chunkSize": meta["chunkSize"],
            "size": size,
            "totalChunks": upload_session.total_chunks(meta),
            "accessToken": info["accessToken"],
            "expiresAt": info["expiresAt"],
        }
    )


def music_service_safe_ext(filename: str) -> str:
    from jt_workbench.services import music as music_service

    return music_service.safe_extension(filename)


@router.post("/baidu/upload/complete")
async def baidu_upload_complete(request: Request, db: DbSession):
    """通用百度网盘直连上传完成：校验远端文件后清理会话。"""
    payload = await request.json() if request.headers.get("content-type") else {}
    payload = payload if isinstance(payload, dict) else {}
    settings = request.app.state.settings
    if object_storage.backend_type(settings) != "BAIDU":
        raise BusinessException("当前存储后端未启用直连上传接口")
    upload_id = str(payload.get("uploadId") or "")
    user = getattr(request.state, "user", None)
    _directory, meta = upload_session.load_session(settings, upload_id, getattr(user, "id", None))
    area = str(meta.get("namespace") or "")
    _require_any_perm(request, db, (_AREA_EDIT_PERMS.get(area, ""),))
    key = str(meta.get("key") or "")
    expected_size = int(meta.get("size") or 0)
    remote = object_storage.remote_meta(settings, key)
    if remote is None:
        raise BusinessException("远端文件不存在，请重新上传")
    try:
        actual_size = int(remote.get("size") or 0)
    except (TypeError, ValueError):
        actual_size = 0
    if actual_size != expected_size:
        raise BusinessException("远端文件大小不一致，请重新上传")

    result = {"supported": True, "area": area, "key": key}
    if area == "music":
        item = music_library.item_for_key(settings, key)
        _delete_replacement_music(settings, meta.get("replaceKey"), key)
        result["item"] = music_library.public_item(item)
    elif area == "book":
        item = book_library.item_for_key(settings, key)
        _delete_replacement_book(settings, meta.get("replaceKey"), key)
        result["item"] = book_library.serialize(item) if item else None
    elif area == "netdisk":
        # 网盘按路径命名，覆盖即替换；无需额外 sidecar 清理
        rel = key[len("baidu:"):] if key.startswith("baidu:") else key
        result["item"] = netdisk.stat_path(settings, rel)
    upload_session.cleanup_session(settings, upload_id)
    return ok(result, msg="已上传")


def _delete_replacement_music(settings, old_key: str | None, new_key: str | None) -> None:
    if not old_key or old_key == new_key:
        return
    try:
        if object_storage.object_exists(settings, old_key):
            object_storage.delete_object(settings, old_key)
    except Exception:
        pass
    try:
        if old_key.startswith(music_library.MUSIC_KEY_PREFIX):
            new_sidecars = set()
            if new_key and new_key.startswith(music_library.MUSIC_KEY_PREFIX):
                new_sidecars = set(music_library.sidecar_keys_for_audio_key(new_key))
            for old_sidecar in music_library.sidecar_keys_for_audio_key(old_key):
                if old_sidecar not in new_sidecars and object_storage.object_exists(settings, old_sidecar):
                    object_storage.delete_object(settings, old_sidecar)
    except Exception:
        pass


def _delete_replacement_book(settings, old_key: str | None, new_key: str | None) -> None:
    if not old_key or old_key == new_key:
        return
    try:
        if object_storage.object_exists(settings, old_key):
            object_storage.delete_object(settings, old_key)
    except Exception:
        pass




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
