from __future__ import annotations

import os

from fastapi import APIRouter, Depends, File, Request, Response, UploadFile
from fastapi.responses import StreamingResponse

from open_admin import BusinessException, get_current_user, ok, page_params, page_payload, require_perm
from jt_workbench.services import music as music_service
from jt_workbench.services import music_library, music_metadata, object_storage, upload_session

router = APIRouter(prefix="/music", dependencies=[Depends(get_current_user)])


def _media_type(item: dict) -> str:
    ext = music_service.extension_of(item.get("filename")) or music_service.extension_of(item.get("format"))
    return music_service.MIME_TYPES.get(ext, "application/octet-stream")


def _delete_replacement(settings, old_key: str | None, new_key: str | None) -> None:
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


@router.post("/page")
async def page(request: Request, _perm=Depends(require_perm("music:read"))):
    settings = request.app.state.settings
    params = dict(request.query_params)
    try:
        body = await request.json()
        if isinstance(body, dict):
            params.update(body)
    except Exception:
        pass
    keyword = str(params.get("keyword") or "").strip().casefold()
    order = str(params.get("order") or "").strip()
    items = [music_library.public_item(item) for item in music_library.list_items(settings)]
    if keyword:
        items = [
            item
            for item in items
            if keyword in str(item.get("title") or "").casefold()
            or keyword in str(item.get("artist") or "").casefold()
            or keyword in str(item.get("filename") or "").casefold()
        ]
    if order == "title":
        items.sort(key=lambda item: (str(item.get("title") or "").casefold(), str(item.get("filename") or "")))
    elif order == "artist":
        items.sort(
            key=lambda item: (
                str(item.get("artist") or "").casefold(),
                str(item.get("title") or "").casefold(),
            )
        )
    page_no, size = page_params(request)
    if "size" not in request.query_params:
        size = 50
    size = max(1, min(int(size or 50), 200))
    total = len(items)
    start = (page_no - 1) * size
    return ok(page_payload(items[start:start + size], total, page_no, size))


@router.get("/stats")
def stats(request: Request, _perm=Depends(require_perm("music:read"))):
    items = music_library.list_items(request.app.state.settings)
    return ok({"total": len(items), "size": sum(int(item.get("size") or 0) for item in items)})


@router.get("/info/{music_id}")
def info(music_id: str, request: Request, _perm=Depends(require_perm("music:read"))):
    item = music_library.resolve_item(request.app.state.settings, music_id)
    return ok(music_library.public_item(item)) if item is not None else ok(None)


@router.post("/create")
async def create(request: Request, _perm=Depends(require_perm("music:edit"))):
    raise BusinessException("音乐库已改为直接读取百度网盘目录，请直接将音频文件放入网盘「音乐」目录")


@router.post("/update")
async def update(request: Request, _perm=Depends(require_perm("music:edit"))):
    raise BusinessException("音乐信息由网盘文件名决定，请直接在百度网盘 App 中重命名文件（如：歌手 - 歌名.mp3）")


@router.post("/delete")
async def delete(request: Request, _perm=Depends(require_perm("music:edit"))):
    settings = request.app.state.settings
    payload = await request.json() if request.headers.get("content-type") else {}
    payload = payload if isinstance(payload, dict) else {}
    item = music_library.resolve_item(settings, payload.get("id"))
    if item is not None:
        keys = [item.get("r2Key")]
        if item.get("r2Key") and str(item["r2Key"]).startswith(music_library.MUSIC_KEY_PREFIX):
            keys.extend(music_library.sidecar_keys_for_audio_key(item["r2Key"]))
        for key in keys:
            if key:
                try:
                    if object_storage.object_exists(settings, key):
                        object_storage.delete_object(settings, key)
                except Exception:
                    pass
    return ok()


@router.post("/upload")
async def upload(request: Request, _perm=Depends(require_perm("music:edit"))):
    settings = request.app.state.settings
    music_library.require_supported(settings)
    form = await request.form()
    file = form.get("file")
    if file is None:
        raise BusinessException("请选择音频文件")
    filename = (getattr(file, "filename", None) or "music.mp3").strip()
    music_service.safe_extension(filename)
    data = await file.read()
    if not data:
        raise BusinessException("请选择音频文件")
    key = object_storage.reserve_object_key(settings, "music", filename)
    try:
        object_storage.save_object(settings, key, data)
    except Exception as exc:
        raise BusinessException(f"上传失败：{exc}") from exc
    item = music_library.item_for_key(settings, key)
    return ok(music_library.public_item(item), msg="已上传")


@router.post("/upload/prepare")
async def upload_prepare(request: Request, _perm=Depends(require_perm("music:edit"))):
    settings = request.app.state.settings
    if object_storage.backend_type(settings) != "BAIDU":
        return ok({"supported": False})
    payload = await request.json() if request.headers.get("content-type") else {}
    payload = payload if isinstance(payload, dict) else {}
    filename = str(payload.get("filename") or "").strip()
    if not filename:
        raise BusinessException("缺少文件名")
    music_service.safe_extension(filename)
    try:
        size = int(payload.get("size") or 0)
    except (TypeError, ValueError) as exc:
        raise BusinessException("文件大小无效") from exc
    if size <= 0:
        raise BusinessException("文件不能为空")
    if size > upload_session.max_upload_bytes():
        raise BusinessException("文件超过 4GB 上限")
    target_id = payload.get("id")
    target = music_library.resolve_item(settings, target_id) if target_id else None
    if target_id and target is None:
        raise BusinessException("音乐不存在")
    old_key = target.get("r2Key") if target else None
    user = getattr(request.state, "user", None)
    meta = upload_session.create_session(
        settings,
        getattr(user, "id", None),
        "music",
        filename,
        size,
        target_id=target_id,
        overwrite_key=old_key,
        replace_key=old_key,
    )
    return ok(
        {
            "supported": True,
            "uploadId": meta["uploadId"],
            "chunkSize": meta["chunkSize"],
            "size": size,
            "totalChunks": upload_session.total_chunks(meta),
        }
    )


@router.post("/upload/chunk")
async def upload_chunk(request: Request, _perm=Depends(require_perm("music:edit"))):
    settings = request.app.state.settings
    upload_id = request.query_params.get("uploadId") or ""
    index = request.query_params.get("index")
    content_length = request.headers.get("content-length")
    if content_length:
        try:
            declared_len = int(content_length)
        except ValueError:
            declared_len = None
        if declared_len is not None and declared_len > upload_session.CHUNK_SIZE:
            raise BusinessException("分片大小超过上限")
    data = await request.body()
    if len(data) > upload_session.CHUNK_SIZE:
        raise BusinessException("分片大小超过上限")
    user = getattr(request.state, "user", None)
    return ok(upload_session.write_chunk(settings, upload_id, getattr(user, "id", None), index, data))


@router.post("/upload/complete")
async def upload_complete(request: Request, _perm=Depends(require_perm("music:edit"))):
    settings = request.app.state.settings
    if object_storage.backend_type(settings) != "BAIDU":
        raise BusinessException("当前存储后端未启用独立上传接口")
    payload = await request.json() if request.headers.get("content-type") else {}
    payload = payload if isinstance(payload, dict) else {}
    upload_id = str(payload.get("uploadId") or "")
    user = getattr(request.state, "user", None)
    meta, assembled = upload_session.assemble_session(settings, upload_id, getattr(user, "id", None))
    key = str(meta.get("key") or "")
    try:
        object_storage.save_object_file(settings, key, assembled)
    except Exception as exc:
        raise BusinessException(f"上传失败：{exc}") from exc
    item = music_library.item_for_key(settings, key)
    _delete_replacement(settings, meta.get("replaceKey"), key)
    upload_session.cleanup_session(settings, upload_id)
    return ok(music_library.public_item(item), msg="已上传")


@router.post("/upload/direct/prepare")
async def upload_direct_prepare(request: Request, _perm=Depends(require_perm("music:edit"))):
    settings = request.app.state.settings
    if object_storage.backend_type(settings) != "BAIDU":
        return ok({"supported": False})
    payload = await request.json() if request.headers.get("content-type") else {}
    payload = payload if isinstance(payload, dict) else {}
    filename = str(payload.get("filename") or "").strip()
    if not filename:
        raise BusinessException("缺少文件名")
    music_service.safe_extension(filename)
    try:
        size = int(payload.get("size") or 0)
    except (TypeError, ValueError) as exc:
        raise BusinessException("文件大小无效") from exc
    if size <= 0:
        raise BusinessException("文件不能为空")
    if size > upload_session.max_upload_bytes():
        raise BusinessException("文件超过 4GB 上限")
    target_id = payload.get("id")
    target = music_library.resolve_item(settings, target_id) if target_id else None
    if target_id and target is None:
        raise BusinessException("音乐不存在")
    old_key = target.get("r2Key") if target else None
    user = getattr(request.state, "user", None)
    meta = upload_session.create_session(
        settings,
        getattr(user, "id", None),
        "music",
        filename,
        size,
        target_id=target_id,
        overwrite_key=old_key,
        replace_key=old_key,
    )
    info = object_storage.direct_upload_info(settings, meta["key"])
    return ok(
        {
            "supported": True,
            "uploadId": meta["uploadId"],
            "objectName": meta["key"],
            "remotePath": info["remotePath"],
            "appName": info["appName"],
            "chunkSize": meta["chunkSize"],
            "size": size,
            "totalChunks": upload_session.total_chunks(meta),
            "accessToken": info["accessToken"],
            "expiresAt": info["expiresAt"],
        }
    )


@router.post("/upload/direct/complete")
async def upload_direct_complete(request: Request, _perm=Depends(require_perm("music:edit"))):
    settings = request.app.state.settings
    if object_storage.backend_type(settings) != "BAIDU":
        raise BusinessException("当前存储后端未启用直连上传接口")
    payload = await request.json() if request.headers.get("content-type") else {}
    payload = payload if isinstance(payload, dict) else {}
    upload_id = str(payload.get("uploadId") or "")
    user = getattr(request.state, "user", None)
    _directory, meta = upload_session.load_session(settings, upload_id, getattr(user, "id", None))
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
    item = music_library.item_for_key(settings, key)
    _delete_replacement(settings, meta.get("replaceKey"), key)
    upload_session.cleanup_session(settings, upload_id)
    return ok(music_library.public_item(item), msg="已上传")


@router.post("/import")
async def import_uploaded(request: Request, _perm=Depends(require_perm("music:edit"))):
    raise BusinessException("音乐库已改为直接读取百度网盘目录，无需导入登记")


@router.post("/baidu/token")
def baidu_token(request: Request, _perm=Depends(require_perm("music:read"))):
    """兼容壳：请优先使用 /storage/baidu/token。"""
    settings = request.app.state.settings
    if object_storage.backend_type(settings) != "BAIDU":
        return ok({"supported": False})
    force = str(request.query_params.get("force") or "").strip().lower() in {"1", "true", "yes"}
    info = object_storage.baidu_token_info(settings, force_refresh=force)
    backend = object_storage.baidu_client(settings)
    return ok(
        {
            "supported": True,
            "accessToken": info["accessToken"],
            "expiresAt": info["expiresAt"],
            "appName": backend.cfg.app_name,
            "rootPath": backend.cfg.root_path,
        }
    )


@router.post("/download/ticket")
async def download_ticket(request: Request, _perm=Depends(require_perm("music:read"))):
    """兼容壳：请优先使用 /storage/baidu/ticket。"""
    settings = request.app.state.settings
    if object_storage.backend_type(settings) != "BAIDU":
        return ok({"supported": False})
    payload = await request.json() if request.headers.get("content-type") else {}
    payload = payload if isinstance(payload, dict) else {}
    item = music_library.resolve_item(settings, payload.get("id"))
    if item is None or not item.get("r2Key"):
        raise BusinessException("这首音乐还没有上传音频文件")
    if not object_storage.is_baidu_key(item["r2Key"]):
        return ok({"supported": False})
    ticket = object_storage.download_ticket(settings, item["r2Key"])
    return ok(
        {
            "supported": True,
            "url": ticket["url"],
            "headers": ticket["headers"],
            "version": item["version"],
            "size": item.get("size") or ticket.get("size"),
            "filename": item.get("filename"),
        }
    )


@router.post("/lrc/upload")
async def upload_lrc(request: Request, _perm=Depends(require_perm("music:edit"))):
    settings = request.app.state.settings
    music_library.require_supported(settings)
    form = await request.form()
    file = form.get("file")
    if file is None:
        raise BusinessException("请选择 LRC 歌词文件")
    music_id = str(form.get("id") or request.query_params.get("id") or "").strip()
    item = music_library.resolve_item(settings, music_id)
    if item is None:
        raise BusinessException("音乐不存在")
    filename = getattr(file, "filename", None) or f"{item.get('title') or 'lyric'}.lrc"
    if not str(filename).lower().endswith(".lrc"):
        raise BusinessException("仅支持 .lrc 歌词文件")
    text = music_service.decode_lrc(await file.read())
    target_key = music_library.lrc_key_for_audio_key(item["r2Key"])
    try:
        object_storage.save_object(settings, target_key, text.encode("utf-8"))
    except Exception as exc:
        raise BusinessException(f"歌词上传失败：{exc}") from exc
    refreshed = music_library.resolve_item(settings, item["id"]) or item
    return ok(music_library.public_item(refreshed), msg="歌词已上传")


@router.post("/lrc/batch-upload")
async def batch_upload_lrc(
    request: Request,
    files: list[UploadFile] = File(...),
    _perm=Depends(require_perm("music:edit")),
):
    settings = request.app.state.settings
    music_library.require_supported(settings)
    if not files:
        raise BusinessException("请选择 LRC 歌词文件")
    if len(files) > 200:
        raise BusinessException("一次最多上传 200 个歌词文件")
    items = music_library.list_items(settings)
    index: dict[str, dict[str, dict]] = {}

    def add_key(key: str, item: dict) -> None:
        if key:
            index.setdefault(key, {})[item["id"]] = item

    for item in items:
        if item.get("filename"):
            add_key(music_library.stem_of(item["filename"]), item)
        if item.get("title"):
            add_key(music_library.stem_of(item["title"]), item)
            if item.get("artist"):
                add_key(music_library.stem_of(f"{item['artist']} - {item['title']}"), item)

    uploaded: list[dict] = []
    failed: list[dict] = []
    for file in files:
        filename = getattr(file, "filename", None) or "lyric.lrc"
        try:
            if not filename.lower().endswith(".lrc"):
                raise BusinessException("仅支持 .lrc 歌词文件")
            candidates = index.get(music_library.stem_of(filename), {})
            if not candidates:
                raise BusinessException("未找到同名歌曲")
            if len(candidates) > 1:
                raise BusinessException("匹配到多首同名歌曲，请改名或在歌曲操作中单独上传")
            item = next(iter(candidates.values()))
            text = music_service.decode_lrc(await file.read())
            target_key = music_library.lrc_key_for_audio_key(item["r2Key"])
            object_storage.save_object(settings, target_key, text.encode("utf-8"))
            uploaded.append({"id": item["id"], "title": item.get("title"), "filename": filename})
        except Exception as exc:
            failed.append({"filename": filename, "message": str(exc)})
    return ok(
        {
            "total": len(files),
            "success": len(uploaded),
            "uploaded": uploaded,
            "failed": failed,
        },
        msg=f"歌词上传完成：成功 {len(uploaded)} 个，失败 {len(failed)} 个",
    )


@router.post("/lrc/delete")
async def delete_lrc(request: Request, _perm=Depends(require_perm("music:edit"))):
    settings = request.app.state.settings
    payload = await request.json() if request.headers.get("content-type") else {}
    payload = payload if isinstance(payload, dict) else {}
    item = music_library.resolve_item(settings, payload.get("id"))
    if item is None:
        raise BusinessException("音乐不存在")
    target_key = music_library.lrc_key_for_audio_key(item["r2Key"])
    try:
        if object_storage.object_exists(settings, target_key):
            object_storage.delete_object(settings, target_key)
    except Exception:
        pass
    refreshed = music_library.resolve_item(settings, item["id"]) or item
    return ok(music_library.public_item(refreshed), msg="歌词已删除")


def _auto_target_items(settings, payload: dict) -> tuple[list[dict], bool]:
    music_id = str(payload.get("id") or "").strip()
    if music_id:
        item = music_library.resolve_item(settings, music_id)
        if item is None:
            raise BusinessException("音乐不存在")
        return [item], True
    ids = payload.get("ids")
    if isinstance(ids, list):
        targets: list[dict] = []
        seen: set[str] = set()
        for raw in ids[:500]:
            target = music_library.resolve_item(settings, raw)
            if target is not None and target["id"] not in seen:
                seen.add(target["id"])
                targets.append(target)
        if not targets:
            raise BusinessException("未找到要处理的音乐")
        return targets, False
    return music_library.list_items(settings), False


def _summary_message(label: str, total: int, success: int, skipped: int, failed: int) -> str:
    parts = [f"成功 {success} 首"]
    if skipped:
        parts.append(f"跳过 {skipped} 首")
    if failed:
        parts.append(f"失败 {failed} 首")
    return f"{label}完成（共 {total} 首）：" + "，".join(parts)


@router.post("/lrc/auto")
async def auto_lrc(request: Request, _perm=Depends(require_perm("music:edit"))):
    settings = request.app.state.settings
    music_library.require_supported(settings)
    payload = await request.json() if request.headers.get("content-type") else {}
    payload = payload if isinstance(payload, dict) else {}
    overwrite = bool(payload.get("overwrite", False))
    targets, single = _auto_target_items(settings, payload)
    if len(targets) > 500:
        raise BusinessException("一次最多处理 500 首音乐")
    results: list[dict] = []
    success = skipped = failed = 0
    for item in targets:
        base = {"id": item["id"], "title": item.get("title"), "artist": item.get("artist")}
        if item.get("hasLrc") and not overwrite:
            skipped += 1
            results.append({**base, "ok": True, "skipped": True, "message": "已有歌词"})
            continue
        try:
            detail = music_metadata.auto_download_lyric(settings, item, overwrite=overwrite)
            if detail.get("skipped"):
                skipped += 1
                results.append({**base, "ok": True, "skipped": True, "message": detail.get("message") or "已有歌词"})
            else:
                success += 1
                results.append(
                    {
                        **base,
                        "ok": True,
                        "skipped": False,
                        "source": detail.get("source"),
                        "synced": detail.get("synced", False),
                        "matchedTitle": detail.get("matchedTitle"),
                        "matchedArtist": detail.get("matchedArtist"),
                    }
                )
        except Exception as exc:
            failed += 1
            results.append({**base, "ok": False, "skipped": False, "message": str(exc)})
    data = {
        "total": len(targets),
        "success": success,
        "skipped": skipped,
        "failed": failed,
        "results": results,
    }
    if single and results and results[0].get("ok"):
        refreshed = music_library.resolve_item(settings, targets[0]["id"])
        if refreshed is not None:
            data["item"] = music_library.public_item(refreshed)
    return ok(data, msg=_summary_message("自动搜索歌词", len(targets), success, skipped, failed))


@router.post("/metadata/auto")
async def auto_metadata(request: Request, _perm=Depends(require_perm("music:edit"))):
    settings = request.app.state.settings
    music_library.require_supported(settings)
    payload = await request.json() if request.headers.get("content-type") else {}
    payload = payload if isinstance(payload, dict) else {}
    overwrite = bool(payload.get("overwrite", False))
    write_lyrics = bool(payload.get("writeLyrics", True))
    targets, single = _auto_target_items(settings, payload)
    if len(targets) > 200:
        raise BusinessException("一次最多处理 200 首音乐")
    results: list[dict] = []
    success = skipped = failed = 0
    for item in targets:
        base = {"id": item["id"], "title": item.get("title"), "artist": item.get("artist")}
        if item.get("metaVersion") and not overwrite:
            skipped += 1
            results.append({**base, "ok": True, "skipped": True, "message": "已有元数据"})
            continue
        try:
            detail = music_metadata.auto_edit_metadata(
                settings,
                item,
                overwrite=overwrite,
                write_lyrics=write_lyrics,
            )
            if detail.get("skipped"):
                skipped += 1
                results.append({**base, "ok": True, "skipped": True, "message": detail.get("message") or "已有元数据"})
            else:
                success += 1
                results.append({**base, "ok": True, "skipped": False, **detail})
        except Exception as exc:
            failed += 1
            results.append({**base, "ok": False, "skipped": False, "message": str(exc)})
    data = {
        "total": len(targets),
        "success": success,
        "skipped": skipped,
        "failed": failed,
        "results": results,
    }
    if single and results and results[0].get("ok"):
        refreshed = music_library.resolve_item(settings, targets[0]["id"])
        if refreshed is not None:
            data["item"] = music_library.public_item(refreshed)
    return ok(data, msg=_summary_message("自动编辑元数据", len(targets), success, skipped, failed))


@router.get("/lrc/{music_id}")
def get_lrc(music_id: str, request: Request, _perm=Depends(require_perm("music:read"))):
    settings = request.app.state.settings
    item = music_library.resolve_item(settings, music_id)
    if item is None:
        return Response(status_code=404)
    target_key = music_library.lrc_key_for_audio_key(item["r2Key"])
    try:
        if not object_storage.object_exists(settings, target_key):
            return Response(status_code=404)
        data = object_storage.read_object(settings, target_key)
    except Exception:
        return Response(status_code=404)
    text = data.decode("utf-8-sig", errors="replace")
    version = item.get("lrcVersion") or ""
    filename = item.get("lrcFilename") or (os.path.splitext(item.get("filename") or "lyric")[0] + ".lrc")
    headers = {
        "Content-Disposition": music_service.content_disposition("inline", filename),
        "Cache-Control": "private, max-age=86400",
        "X-Music-Lyric-Version": version,
        "ETag": f'"{version}"',
    }
    return Response(content=text.encode("utf-8"), media_type="text/plain; charset=utf-8", headers=headers)


def _parse_byte_range(header: str | None, size: int) -> tuple[int, int] | None:
    """解析单段 HTTP Range（bytes=start-end / start- / -suffix），不合法时抛 ValueError。"""
    if not header:
        return None
    text = header.strip()
    if not text:
        return None
    if not text.lower().startswith("bytes="):
        raise ValueError("unsupported range unit")
    spec = text[6:].strip()
    if not spec or "," in spec or "-" not in spec or size <= 0:
        raise ValueError("invalid range")
    start_part, end_part = spec.split("-", 1)
    start_part = start_part.strip()
    end_part = end_part.strip()
    if not start_part:
        if not end_part.isdigit():
            raise ValueError("invalid suffix range")
        suffix = int(end_part)
        if suffix <= 0:
            raise ValueError("invalid suffix range")
        start = max(0, size - suffix)
        end = size - 1
    else:
        if not start_part.isdigit() or (end_part and not end_part.isdigit()):
            raise ValueError("invalid range bounds")
        start = int(start_part)
        if start >= size:
            raise ValueError("range not satisfiable")
        end = int(end_part) if end_part else size - 1
        if end < start:
            raise ValueError("invalid range bounds")
        end = min(end, size - 1)
    return start, end


def _stream_headers(item: dict, filename: str, version: str) -> dict[str, str]:
    return {
        "Content-Disposition": music_service.content_disposition("inline", filename),
        "Cache-Control": "private, max-age=86400",
        "Accept-Ranges": "bytes",
        "X-Music-Version": version,
        "ETag": f'"{version}"',
    }


def _iter_object_chunks(stream, *, skip: int = 0, limit: int | None = None):
    remaining_skip = max(0, int(skip or 0))
    remaining = limit
    try:
        for chunk in stream.iter_chunks():
            if not chunk:
                continue
            if remaining_skip:
                if len(chunk) <= remaining_skip:
                    remaining_skip -= len(chunk)
                    continue
                chunk = chunk[remaining_skip:]
                remaining_skip = 0
            if remaining is not None:
                if remaining <= 0:
                    break
                if len(chunk) > remaining:
                    chunk = chunk[:remaining]
                remaining -= len(chunk)
            if chunk:
                yield chunk
            if remaining == 0:
                break
    finally:
        stream.close()


@router.head("/stream/{music_id}", include_in_schema=False)
@router.get("/stream/{music_id}")
def stream_music(music_id: str, request: Request, _perm=Depends(require_perm("music:read"))):
    """支持 HTTP Range 的在线播放流：直接从对象存储按需转发，不落百度本地缓存。"""
    settings = request.app.state.settings
    item = music_library.resolve_item(settings, music_id)
    if item is None or not item.get("r2Key"):
        return Response(status_code=404)
    filename = item.get("filename") or f"{music_id}.mp3"
    version = item.get("version") or ""
    size = int(item.get("size") or 0)
    headers = _stream_headers(item, filename, version)
    if size > 0:
        headers["Content-Length"] = str(size)
    if request.method == "HEAD":
        return Response(status_code=200, media_type=_media_type(item), headers=headers)

    requested: tuple[int, int] | None = None
    range_header = request.headers.get("range")
    if range_header:
        try:
            requested = _parse_byte_range(range_header, size)
        except ValueError:
            bad_headers = _stream_headers(item, filename, version)
            bad_headers["Content-Range"] = f"bytes */{size}" if size > 0 else "bytes */*"
            return Response(status_code=416, headers=bad_headers)

    start = requested[0] if requested else None
    end = requested[1] if requested else None
    stream = object_storage.open_object_stream(settings, item["r2Key"], start, end)
    skip = 0
    limit = None
    if requested and start is not None and end is not None:
        length = end - start + 1
        headers["Content-Range"] = f"bytes {start}-{end}/{size}"
        headers["Content-Length"] = str(length)
        upstream_start = int(getattr(stream, "start_offset", start) or 0)
        skip = max(0, start - upstream_start)
        limit = length
        status_code = 206
    else:
        status_code = 200
    return StreamingResponse(
        _iter_object_chunks(stream, skip=skip, limit=limit),
        status_code=status_code,
        media_type=_media_type(item),
        headers=headers,
    )


@router.get("/file/{music_id}")
def file_inline(music_id: str, request: Request, _perm=Depends(require_perm("music:read"))):
    settings = request.app.state.settings
    item = music_library.resolve_item(settings, music_id)
    if item is None or not item.get("r2Key"):
        return Response(status_code=404)
    data = object_storage.read_object(settings, item["r2Key"])
    filename = item.get("filename") or f"{music_id}.mp3"
    version = item.get("version") or ""
    headers = {
        "Content-Disposition": music_service.content_disposition("inline", filename),
        "Cache-Control": "private, max-age=86400",
        "X-Music-Version": version,
        "ETag": f'"{version}"',
    }
    if item.get("size"):
        headers["Content-Length"] = str(item["size"])
    return Response(content=data, media_type=_media_type(item), headers=headers)


@router.get("/download/{music_id}")
def download(music_id: str, request: Request, _perm=Depends(require_perm("music:read"))):
    settings = request.app.state.settings
    item = music_library.resolve_item(settings, music_id)
    if item is None or not item.get("r2Key"):
        return Response(status_code=404)
    filename = item.get("filename") or f"{music_id}.mp3"
    data = object_storage.read_object(settings, item["r2Key"])
    version = item.get("version") or ""
    headers = {
        "Content-Disposition": music_service.content_disposition("attachment", filename),
        "X-Music-Version": version,
        "ETag": f'"{version}"',
    }
    if item.get("size"):
        headers["Content-Length"] = str(item["size"])
    return Response(content=data, media_type=_media_type(item), headers=headers)
