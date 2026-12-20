from __future__ import annotations

from fastapi import APIRouter, Depends, Request, Response
from fastapi.responses import StreamingResponse

from open_admin import BusinessException, get_current_user, ok, require_perm
from jt_workbench.services import netdisk, object_storage, upload_session

router = APIRouter(prefix="/netdisk", dependencies=[Depends(get_current_user)])


def _user_id(request: Request) -> str | None:
    user = getattr(request.state, "user", None)
    return getattr(user, "id", None)


@router.get("/list")
def list_dir(request: Request, dir: str = "", _perm=Depends(require_perm("netdisk:read"))):
    items = netdisk.list_directory(request.app.state.settings, dir)
    return ok(items)


@router.get("/stat")
def stat_path(request: Request, path: str = "", _perm=Depends(require_perm("netdisk:read"))):
    return ok(netdisk.stat_path(request.app.state.settings, path))


@router.post("/mkdir")
async def mkdir(request: Request, _perm=Depends(require_perm("netdisk:edit"))):
    payload = await request.json() if request.headers.get("content-type") else {}
    payload = payload if isinstance(payload, dict) else {}
    entry = netdisk.create_directory(request.app.state.settings, payload.get("dir"), payload.get("name"))
    return ok(entry, msg="文件夹已创建")


@router.post("/rename")
async def rename(request: Request, _perm=Depends(require_perm("netdisk:edit"))):
    payload = await request.json() if request.headers.get("content-type") else {}
    payload = payload if isinstance(payload, dict) else {}
    entry = netdisk.rename_path(request.app.state.settings, payload.get("path"), payload.get("name"))
    return ok(entry, msg="已重命名")


@router.post("/delete")
async def delete(request: Request, _perm=Depends(require_perm("netdisk:edit"))):
    payload = await request.json() if request.headers.get("content-type") else {}
    payload = payload if isinstance(payload, dict) else {}
    result = netdisk.delete_paths(request.app.state.settings, payload.get("paths"))
    return ok(result, msg="已删除")


@router.post("/upload/prepare")
async def upload_prepare(request: Request, _perm=Depends(require_perm("netdisk:edit"))):
    payload = await request.json() if request.headers.get("content-type") else {}
    payload = payload if isinstance(payload, dict) else {}
    info = netdisk.prepare_upload(
        request.app.state.settings,
        _user_id(request),
        payload.get("dir"),
        payload.get("filename"),
        payload.get("size"),
        overwrite=bool(payload.get("overwrite")),
    )
    return ok(info)


@router.post("/upload/chunk")
async def upload_chunk(request: Request, _perm=Depends(require_perm("netdisk:edit"))):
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
    return ok(upload_session.write_chunk(settings, upload_id, _user_id(request), index, data))


@router.post("/upload/complete")
async def upload_complete(request: Request, _perm=Depends(require_perm("netdisk:edit"))):
    payload = await request.json() if request.headers.get("content-type") else {}
    payload = payload if isinstance(payload, dict) else {}
    entry = netdisk.complete_upload(request.app.state.settings, _user_id(request), str(payload.get("uploadId") or ""))
    return ok(entry, msg="上传完成")


@router.post("/upload/abort")
async def upload_abort(request: Request, _perm=Depends(require_perm("netdisk:edit"))):
    payload = await request.json() if request.headers.get("content-type") else {}
    payload = payload if isinstance(payload, dict) else {}
    netdisk.abort_upload(request.app.state.settings, str(payload.get("uploadId") or ""))
    return ok()


def _parse_byte_range(header: str | None, size: int) -> tuple[int, int] | None:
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


def _iter_chunks(stream, *, skip: int = 0, limit: int | None = None):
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


@router.head("/download", include_in_schema=False)
@router.get("/download")
def download(request: Request, path: str = "", inline: bool = False, _perm=Depends(require_perm("netdisk:read"))):
    settings = request.app.state.settings
    rel = netdisk.normalize_path(path)
    entry = netdisk.stat_path(settings, rel)
    if entry is None:
        return Response(status_code=404)
    if entry.get("isDir"):
        raise BusinessException("不能下载文件夹")
    key = netdisk.object_key(rel)
    filename = entry.get("name") or rel.rsplit("/", 1)[-1]
    size = int(entry.get("size") or 0)
    media_type = netdisk.media_type_for(filename)
    headers = {
        "Content-Disposition": netdisk.content_disposition("inline" if inline else "attachment", filename),
        "Cache-Control": "private, max-age=60",
        "Accept-Ranges": "bytes",
    }
    if size > 0:
        headers["Content-Length"] = str(size)
    if request.method == "HEAD":
        return Response(status_code=200, media_type=media_type, headers=headers)

    requested: tuple[int, int] | None = None
    range_header = request.headers.get("range")
    if range_header:
        try:
            requested = _parse_byte_range(range_header, size)
        except ValueError:
            headers["Content-Range"] = f"bytes */{size}" if size > 0 else "bytes */*"
            return Response(status_code=416, headers=headers)

    start = requested[0] if requested else None
    end = requested[1] if requested else None
    stream = object_storage.open_object_stream(settings, key, start, end)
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
        _iter_chunks(stream, skip=skip, limit=limit),
        status_code=status_code,
        media_type=media_type,
        headers=headers,
    )
