from __future__ import annotations

import os
import re

from fastapi import APIRouter, Depends, File, Request, Response, UploadFile
from sqlalchemy import func, or_, select

from open_admin import (
    BusinessException,
    DbSession,
    confirm_temp_files,
    get_current_user,
    ok,
    page_params,
    page_payload,
    require_perm,
    write_log,
)
from open_admin.core.files import (
    delete_by_object_name,
    delete_physical,
    exists_physical,
    find_by_object_name,
)
from open_admin.core.utils import now
from open_admin.models import uuid7
from jt_workbench.models import Music, MusicLyric
from jt_workbench.services import music as music_service
from jt_workbench.services import object_storage, upload_session

router = APIRouter(prefix="/music", dependencies=[Depends(get_current_user)])


def _lyric_of(db, music_id: str) -> MusicLyric | None:
    return db.execute(
        select(MusicLyric).where(MusicLyric.music_id == music_id)
    ).scalars().first()


def _serialize(db, row: Music) -> dict:
    return music_service.serialize_music(row, _lyric_of(db, row.id))


def _lyrics_by_ids(db, ids: list[str]) -> dict[str, MusicLyric]:
    if not ids:
        return {}
    rows = db.execute(select(MusicLyric).where(MusicLyric.music_id.in_(ids))).scalars().all()
    return {row.music_id: row for row in rows}


def _apply_music_fields(row: Music, payload: dict) -> None:
    if "title" in payload:
        row.title = music_service._clean_text(payload.get("title"), 512)
    if "artist" in payload:
        row.artist = music_service._clean_text(payload.get("artist"), 512)
    if "album" in payload:
        row.album = music_service._clean_text(payload.get("album"), 512)
    if "duration" in payload:
        row.duration = music_service.normalize_duration(payload.get("duration"))


def _remove_stored_file(db, settings, object_key: str | None) -> None:
    if not object_key:
        return
    if object_storage.is_baidu_key(object_key):
        object_storage.delete_object(settings, object_key)
        return
    file_row = find_by_object_name(db, object_key)
    if file_row is not None:
        if file_row.join_table and file_row.join_table != "music":
            return
        delete_by_object_name(db, settings, object_key)
        return
    delete_physical(settings, object_key)


@router.post("/page")
async def page(request: Request, db: DbSession, _perm=Depends(require_perm("music:read"))):
    params = dict(request.query_params)
    try:
        body = await request.json()
        if isinstance(body, dict):
            params.update(body)
    except Exception:
        pass
    keyword = str(params.get("keyword") or "").strip()
    order = str(params.get("order") or "").strip()

    stmt = select(Music)
    if keyword:
        like = f"%{keyword}%"
        stmt = stmt.where(
            or_(
                Music.title.like(like),
                Music.artist.like(like),
                Music.album.like(like),
                Music.filename.like(like),
            )
        )
    order_map = {
        "recent": (Music.update_time.desc(),),
        "created": (Music.create_time.desc(),),
        "title": (Music.title.asc(),),
        "artist": (Music.artist.asc(), Music.title.asc()),
    }
    stmt = stmt.order_by(*(order_map.get(order) or order_map["recent"]), Music.id.asc())

    page_no, size = page_params(request)
    if "size" not in request.query_params:
        size = 50
    size = max(1, min(int(size or 50), 200))
    total = db.scalar(select(func.count()).select_from(stmt.order_by(None).subquery())) or 0
    rows = db.execute(stmt.offset((page_no - 1) * size).limit(size)).scalars().all()
    lyrics = _lyrics_by_ids(db, [row.id for row in rows])
    content = [music_service.serialize_music(row, lyrics.get(row.id)) for row in rows]
    return ok(page_payload(content, int(total), page_no, size))


@router.get("/stats")
def stats(db: DbSession, _perm=Depends(require_perm("music:read"))):
    total = db.scalar(select(func.count()).select_from(Music)) or 0
    size = db.scalar(select(func.coalesce(func.sum(Music.size), 0)).select_from(Music)) or 0
    return ok({"total": int(total), "size": int(size)})


@router.get("/info/{music_id}")
def info(music_id: str, db: DbSession, _perm=Depends(require_perm("music:read"))):
    row = db.get(Music, music_id)
    return ok(_serialize(db, row)) if row is not None else ok(None)


@router.post("/create")
async def create(request: Request, db: DbSession, _perm=Depends(require_perm("music:edit"))):
    payload = await request.json()
    payload = payload if isinstance(payload, dict) else {}
    current = now()
    row = Music(id=uuid7(), create_time=current, update_time=current)
    _apply_music_fields(row, payload)
    if not row.title:
        row.title = music_service._clean_text(payload.get("filename") or payload.get("title"), 512) or "未命名音乐"
    db.add(row)
    db.flush()
    return ok(_serialize(db, row))


@router.post("/update")
async def update(request: Request, db: DbSession, _perm=Depends(require_perm("music:edit"))):
    payload = await request.json()
    payload = payload if isinstance(payload, dict) else {}
    row = db.get(Music, str(payload.get("id"))) if payload.get("id") else None
    if row is not None:
        _apply_music_fields(row, payload)
        row.update_time = now()
        db.flush()
    return ok(_serialize(db, row)) if row is not None else ok(None)


@router.post("/delete")
async def delete(request: Request, db: DbSession, _perm=Depends(require_perm("music:edit"))):
    payload = await request.json() if request.headers.get("content-type") else {}
    payload = payload if isinstance(payload, dict) else {}
    music_id = payload.get("id")
    row = db.get(Music, str(music_id)) if music_id else None
    if row is not None:
        settings = request.app.state.settings
        old_key = row.r2_key
        title = row.title or row.filename or ""
        lyric = _lyric_of(db, row.id)
        if lyric is not None:
            if lyric.lrc_key:
                try:
                    object_storage.delete_object(settings, lyric.lrc_key)
                except Exception:
                    pass
            db.delete(lyric)
        db.delete(row)
        db.flush()
        _remove_stored_file(db, settings, old_key)
        write_log(db, "音乐-删除", f"删除音乐「{title}」", request=request)
    return ok()


@router.post("/upload")
async def upload(request: Request, db: DbSession, _perm=Depends(require_perm("music:edit"))):
    settings = request.app.state.settings
    form = await request.form()
    file = form.get("file")
    if file is None:
        raise BusinessException("请选择音频文件")
    filename = (getattr(file, "filename", None) or "music.mp3").strip()
    ext = music_service.safe_extension(filename)
    data = await file.read()
    if not data:
        raise BusinessException("请选择音频文件")

    music_id = form.get("id") or request.query_params.get("id")
    row = db.get(Music, str(music_id)) if music_id else None
    if music_id and row is None:
        raise BusinessException("音乐不存在")

    old_key = row.r2_key if row is not None else None
    key = object_storage.reserve_object_key(settings, "music", filename, overwrite_key=old_key)
    try:
        object_storage.save_object(settings, key, data)
    except Exception as exc:
        raise BusinessException(f"上传失败：{exc}") from exc

    parsed_title, parsed_artist = music_service.title_artist_from_filename(filename)
    current = now()
    if row is None:
        row = Music(
            id=uuid7(),
            title=parsed_title,
            artist=parsed_artist,
            create_time=current,
        )
    row.r2_key = key
    row.filename = filename
    row.format = ext
    row.size = len(data)
    row.update_time = current
    _apply_music_fields(row, {k: v for k, v in form.items() if k in ("title", "artist", "album", "duration")})
    db.add(row)
    db.flush()
    if old_key and old_key != key:
        _remove_stored_file(db, settings, old_key)
    write_log(db, "音乐-上传", f"上传音乐「{row.title or filename}」", request=request)
    return ok(_serialize(db, row), msg="已上传")


@router.post("/upload/prepare")
async def upload_prepare(request: Request, db: DbSession, _perm=Depends(require_perm("music:edit"))):
    """音乐独立存储上传预创建；仅百度网盘模式启用分片代理上传。"""
    settings = request.app.state.settings
    if not upload_session.is_supported(settings):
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
    target_row = db.get(Music, str(target_id)) if target_id else None
    if target_id and target_row is None:
        raise BusinessException("音乐不存在")
    user = getattr(request.state, "user", None)
    meta = upload_session.create_session(
        settings,
        getattr(user, "id", None),
        "music",
        filename,
        size,
        target_id,
        overwrite_key=target_row.r2_key if target_row is not None else None,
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
    info = upload_session.write_chunk(settings, upload_id, getattr(user, "id", None), index, data)
    return ok(info)


def _commit_music_upload(db, settings, request, meta: dict, size: int):
    filename = str(meta.get("filename") or "music.mp3").strip()
    ext = music_service.safe_extension(filename)
    target_id = meta.get("targetId")
    row = db.get(Music, str(target_id)) if target_id else None
    if target_id and row is None:
        raise BusinessException("音乐不存在")
    old_key = row.r2_key if row is not None else None
    key = str(meta.get("key") or "")
    parsed_title, parsed_artist = music_service.title_artist_from_filename(filename)
    current = now()
    if row is None:
        row = Music(
            id=uuid7(),
            title=parsed_title,
            artist=parsed_artist,
            create_time=current,
        )
    row.r2_key = key
    row.filename = filename
    row.format = ext
    row.size = int(size)
    row.update_time = current
    db.add(row)
    db.flush()
    if old_key and old_key != key:
        _remove_stored_file(db, settings, old_key)
    write_log(db, "音乐-上传", f"上传音乐「{row.title or filename}」", request=request)
    return row


@router.post("/upload/complete")
async def upload_complete(request: Request, db: DbSession, _perm=Depends(require_perm("music:edit"))):
    settings = request.app.state.settings
    if not upload_session.is_supported(settings):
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
    row = _commit_music_upload(
        db,
        settings,
        request,
        meta,
        int(meta.get("size") or assembled.stat().st_size),
    )
    upload_session.cleanup_session(settings, upload_id)
    return ok(_serialize(db, row), msg="已上传")


@router.post("/upload/direct/prepare")
async def upload_direct_prepare(request: Request, db: DbSession, _perm=Depends(require_perm("music:edit"))):
    """原生客户端直连百度网盘上传：返回上传会话、目标路径与服务端令牌。"""
    settings = request.app.state.settings
    if not upload_session.is_supported(settings):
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
    target_row = db.get(Music, str(target_id)) if target_id else None
    if target_id and target_row is None:
        raise BusinessException("音乐不存在")
    user = getattr(request.state, "user", None)
    meta = upload_session.create_session(
        settings,
        getattr(user, "id", None),
        "music",
        filename,
        size,
        target_id,
        overwrite_key=target_row.r2_key if target_row is not None else None,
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
async def upload_direct_complete(request: Request, db: DbSession, _perm=Depends(require_perm("music:edit"))):
    settings = request.app.state.settings
    if not upload_session.is_supported(settings):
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
    row = _commit_music_upload(db, settings, request, meta, expected_size)
    upload_session.cleanup_session(settings, upload_id)
    return ok(_serialize(db, row), msg="已上传")


@router.post("/baidu/token")
def baidu_token(request: Request, _perm=Depends(require_perm("music:edit"))):
    settings = request.app.state.settings
    if not upload_session.is_supported(settings):
        return ok({"supported": False})
    info = object_storage.baidu_token_info(settings)
    return ok({"supported": True, "accessToken": info["accessToken"], "expiresAt": info["expiresAt"]})


@router.post("/download/ticket")
async def download_ticket(request: Request, db: DbSession, _perm=Depends(require_perm("music:read"))):
    settings = request.app.state.settings
    if not upload_session.is_supported(settings):
        return ok({"supported": False})
    payload = await request.json() if request.headers.get("content-type") else {}
    payload = payload if isinstance(payload, dict) else {}
    music_id = str(payload.get("id") or "").strip()
    row = db.get(Music, music_id) if music_id else None
    if row is None or not row.r2_key:
        raise BusinessException("这首音乐还没有上传音频文件")
    if not object_storage.is_baidu_key(row.r2_key):
        return ok({"supported": False})
    ticket = object_storage.download_ticket(settings, row.r2_key)
    return ok(
        {
            "supported": True,
            "url": ticket["url"],
            "headers": ticket["headers"],
            "version": music_service.version_of(row),
            "size": row.size or ticket.get("size"),
            "filename": music_service.download_filename(row),
        }
    )


@router.post("/import")
async def import_uploaded(request: Request, db: DbSession, _perm=Depends(require_perm("music:edit"))):
    """把框架 SysFile 直传/分片上传得到的 objectName 登记为音乐。"""
    settings = request.app.state.settings
    payload = await request.json() if request.headers.get("content-type") else {}
    payload = payload if isinstance(payload, dict) else {}
    object_name = str(payload.get("objectName") or "").strip().lstrip("/")
    if not object_name:
        raise BusinessException("缺少上传文件标识")
    if ".." in object_name or "\\" in object_name:
        raise BusinessException("非法文件路径")

    file_row = find_by_object_name(db, object_name)
    origin_name = (file_row.origin_name if file_row is not None else None) or payload.get("filename") or object_name.rsplit("/", 1)[-1]
    filename = str(payload.get("filename") or origin_name).strip()
    ext = music_service.safe_extension(filename, fallback=object_name)
    if not exists_physical(settings, object_name):
        raise BusinessException("上传文件不存在，请重新上传")

    music_id = payload.get("id")
    row = db.get(Music, str(music_id)) if music_id else None
    if music_id and row is None:
        raise BusinessException("音乐不存在")
    old_key = row.r2_key if row is not None else None

    parsed_title, parsed_artist = music_service.title_artist_from_filename(filename)
    current = now()
    if row is None:
        row = Music(
            id=uuid7(),
            title=parsed_title,
            artist=parsed_artist,
            create_time=current,
        )
    row.r2_key = object_name
    row.filename = filename
    row.format = ext
    row.size = int(file_row.size) if file_row is not None and file_row.size else None
    if not row.size:
        try:
            row.size = int(os.path.getsize(settings.upload_dir / object_name)) if str(settings.file_store_type or "LOCAL").upper() != "S3" else None
        except Exception:
            row.size = None
    row.update_time = current
    _apply_music_fields(row, payload)
    db.add(row)
    db.flush()
    confirm_temp_files(db, "music", row.id, [object_name])
    if old_key and old_key != object_name:
        _remove_stored_file(db, settings, old_key)
    write_log(db, "音乐-上传", f"上传音乐「{row.title or filename}」", request=request)
    return ok(_serialize(db, row), msg="已上传")


def _store_lyric(db, settings, row: Music, filename: str, data: bytes) -> MusicLyric:
    filename = os.path.basename(str(filename or "").replace("\\", "/")).strip() or f"{row.title or row.id}.lrc"
    if not filename.lower().endswith(".lrc"):
        raise BusinessException("仅支持 .lrc 歌词文件")
    text = music_service.decode_lrc(data)
    lyric = _lyric_of(db, row.id)
    old_key = lyric.lrc_key if lyric is not None else None
    new_key = object_storage.reserve_object_key(settings, "music", filename, overwrite_key=old_key)
    try:
        object_storage.save_object(settings, new_key, text.encode("utf-8"))
    except Exception as exc:
        raise BusinessException(f"歌词上传失败：{exc}") from exc
    current = now()
    if lyric is None:
        lyric = MusicLyric(
            id=uuid7(),
            music_id=row.id,
            create_time=current,
            update_time=current,
        )
        db.add(lyric)
    lyric.lrc_key = new_key
    lyric.filename = filename
    lyric.size = len(data)
    lyric.update_time = current
    db.flush()
    if old_key and old_key != new_key:
        try:
            object_storage.delete_object(settings, old_key)
        except Exception:
            pass
    return lyric


@router.post("/lrc/upload")
async def upload_lrc(request: Request, db: DbSession, _perm=Depends(require_perm("music:edit"))):
    settings = request.app.state.settings
    form = await request.form()
    file = form.get("file")
    if file is None:
        raise BusinessException("请选择 LRC 歌词文件")
    music_id = str(form.get("id") or request.query_params.get("id") or "").strip()
    row = db.get(Music, music_id) if music_id else None
    if row is None:
        raise BusinessException("音乐不存在")
    filename = getattr(file, "filename", None) or f"{row.title or row.id}.lrc"
    data = await file.read()
    _store_lyric(db, settings, row, filename, data)
    write_log(db, "音乐-上传歌词", f"上传歌词《{row.title or row.filename or filename}》", request=request)
    return ok(_serialize(db, row), msg="歌词已上传")


def _lyric_stem(name: str | None) -> str:
    base = os.path.basename(str(name or "").replace("\\", "/")).strip()
    if "." in base:
        base = base.rsplit(".", 1)[0]
    return re.sub(r"\s+", " ", base).casefold()


@router.post("/lrc/batch-upload")
async def batch_upload_lrc(
    request: Request,
    db: DbSession,
    files: list[UploadFile] = File(...),
    _perm=Depends(require_perm("music:edit")),
):
    settings = request.app.state.settings
    if not files:
        raise BusinessException("请选择 LRC 歌词文件")
    if len(files) > 200:
        raise BusinessException("一次最多上传 200 个歌词文件")
    rows = db.execute(select(Music)).scalars().all()
    index: dict[str, dict[str, Music]] = {}

    def add_key(key: str, row: Music) -> None:
        if not key:
            return
        index.setdefault(key, {})[row.id] = row

    for row in rows:
        if row.filename:
            add_key(_lyric_stem(row.filename), row)
        if row.title:
            add_key(_lyric_stem(row.title), row)
            if row.artist:
                add_key(_lyric_stem(f"{row.artist} - {row.title}"), row)

    uploaded: list[dict] = []
    failed: list[dict] = []
    for file in files:
        filename = getattr(file, "filename", None) or "lyric.lrc"
        try:
            if not filename.lower().endswith(".lrc"):
                raise BusinessException("仅支持 .lrc 歌词文件")
            candidates = index.get(_lyric_stem(filename), {})
            if not candidates:
                raise BusinessException("未找到同名歌曲")
            if len(candidates) > 1:
                raise BusinessException("匹配到多首同名歌曲，请改名或在歌曲操作中单独上传")
            row = next(iter(candidates.values()))
            data = await file.read()
            _store_lyric(db, settings, row, filename, data)
            db.commit()
            uploaded.append({"id": row.id, "title": row.title, "filename": filename})
            write_log(db, "音乐-上传歌词", f"上传歌词《{row.title or row.filename or filename}》", request=request)
        except Exception as exc:
            try:
                db.rollback()
            except Exception:
                pass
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
async def delete_lrc(request: Request, db: DbSession, _perm=Depends(require_perm("music:edit"))):
    payload = await request.json() if request.headers.get("content-type") else {}
    payload = payload if isinstance(payload, dict) else {}
    music_id = str(payload.get("id") or "").strip()
    row = db.get(Music, music_id) if music_id else None
    if row is None:
        raise BusinessException("音乐不存在")
    lyric = _lyric_of(db, row.id)
    if lyric is not None:
        if lyric.lrc_key:
            try:
                object_storage.delete_object(request.app.state.settings, lyric.lrc_key)
            except Exception:
                pass
        db.delete(lyric)
        db.flush()
        write_log(db, "音乐-删除歌词", f"删除歌词《{row.title or row.filename or row.id}》", request=request)
    return ok(_serialize(db, row), msg="歌词已删除")


@router.get("/lrc/{music_id}")
def get_lrc(music_id: str, request: Request, db: DbSession, _perm=Depends(require_perm("music:read"))):
    row = db.get(Music, music_id)
    lyric = _lyric_of(db, music_id) if row is not None else None
    if row is None or lyric is None or not lyric.lrc_key:
        return Response(status_code=404)
    try:
        data = object_storage.read_object(request.app.state.settings, lyric.lrc_key)
    except Exception:
        return Response(status_code=404)
    text = data.decode("utf-8-sig", errors="replace")
    filename = lyric.filename or f"{row.title or row.id}.lrc"
    version = music_service.lyric_version_of(lyric) or ""
    headers = {
        "Content-Disposition": music_service.content_disposition("inline", filename),
        "Cache-Control": "private, max-age=86400",
        "X-Music-Lyric-Version": version,
        "ETag": f'"{version}"',
    }
    return Response(content=text.encode("utf-8"), media_type="text/plain; charset=utf-8", headers=headers)


@router.get("/file/{music_id}")
def file_inline(music_id: str, request: Request, db: DbSession, _perm=Depends(require_perm("music:read"))):
    row = db.get(Music, music_id)
    if row is None or not row.r2_key:
        return Response(status_code=404)
    data = music_service.download_bytes(request.app.state.settings, row)
    filename = music_service.download_filename(row)
    version = music_service.version_of(row)
    headers = {
        "Content-Disposition": music_service.content_disposition("inline", filename),
        "Cache-Control": "private, max-age=86400",
        "X-Music-Version": version,
        "ETag": f'"{version}"',
    }
    if row.size and row.size > 0:
        headers["Content-Length"] = str(row.size)
    return Response(content=data, media_type=music_service.media_type(row), headers=headers)


@router.get("/download/{music_id}")
def download(music_id: str, request: Request, db: DbSession, _perm=Depends(require_perm("music:read"))):
    row = db.get(Music, music_id)
    if row is None or not row.r2_key:
        return Response(status_code=404)
    filename = music_service.download_filename(row)
    data = music_service.download_bytes(request.app.state.settings, row)
    version = music_service.version_of(row)
    headers = {
        "Content-Disposition": music_service.content_disposition("attachment", filename),
        "X-Music-Version": version,
        "ETag": f'"{version}"',
    }
    if row.size and row.size > 0:
        headers["Content-Length"] = str(row.size)
    return Response(content=data, media_type=music_service.media_type(row), headers=headers)
