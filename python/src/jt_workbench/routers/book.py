from __future__ import annotations

import urllib.parse
import zipfile

from fastapi import APIRouter, Depends, Request, Response

from open_admin import BusinessException, DbSession, get_current_user, ok, page_params, page_payload, require_perm
from jt_workbench.models import BookProgress
from jt_workbench.services import book as book_service
from jt_workbench.services import book_library, book_progress_store, object_storage

router = APIRouter(prefix="/book", dependencies=[Depends(get_current_user)])


def _content_disposition(kind: str, filename: str) -> str:
    return f"{kind}; filename*=UTF-8''{urllib.parse.quote(filename)}"


def _media_type(filename: str | None) -> str:
    name = str(filename or "").lower()
    if name.endswith(".pdf"):
        return "application/pdf"
    if name.endswith(".epub"):
        return "application/epub+zip"
    return "application/octet-stream"


def _progress_map(settings, db, keys: list[str]) -> dict[str, BookProgress]:
    if not keys:
        return {}
    result = book_progress_store.get_progress_map(settings, keys, db=db)
    missing = [key for key in keys if key not in result]
    if missing:
        rows = db.query(BookProgress).filter(BookProgress.book_key.in_(missing)).all()
        for row in rows:
            result[row.book_key] = row
    return result


def _get_progress(settings, db, key: str) -> BookProgress | None:
    row = book_progress_store.get_progress(settings, key, db=db)
    if row is not None:
        return row
    return db.get(BookProgress, key)


@router.post("/page")
async def page(request: Request, db: DbSession, _perm=Depends(require_perm("book:read"))):
    settings = request.app.state.settings
    params = dict(request.query_params)
    try:
        body = await request.json()
        if isinstance(body, dict):
            params.update(body)
    except Exception:
        pass
    keyword = str(params.get("keyword") or "").strip().casefold()
    status_filter = str(params.get("status") or "").strip()
    order = str(params.get("order") or "").strip()
    items = book_library.list_items(settings)
    progress_map = _progress_map(settings, db, [item["r2Key"] for item in items])
    result = [book_library.serialize(item, progress_map.get(item["r2Key"])) for item in items]
    if keyword:
        result = [
            row for row in result
            if keyword in str(row.get("title") or "").casefold()
            or keyword in str(row.get("filename") or "").casefold()
        ]
    if status_filter:
        result = [row for row in result if (row.get("status") or "unread") == status_filter]
    if order == "title":
        result.sort(key=lambda row: (str(row.get("title") or "").casefold(), str(row.get("filename") or "")))
    elif order == "lastRead":
        result.sort(key=lambda row: (int(row.get("lastReadAt") or 0), int(row.get("lastReadAt") or 0)), reverse=True)
    page_no, size = page_params(request)
    if "size" not in request.query_params:
        size = 24
    size = max(1, min(int(size or 24), 200))
    total = len(result)
    start = (page_no - 1) * size
    return ok(page_payload(result[start:start + size], total, page_no, size))


@router.get("/stats")
def stats(request: Request, db: DbSession, _perm=Depends(require_perm("book:read"))):
    settings = request.app.state.settings
    items = book_library.list_items(settings)
    progress_map = _progress_map(settings, db, [item["r2Key"] for item in items])
    unread = reading = read = 0
    for item in items:
        row = progress_map.get(item["r2Key"])
        status = (row.status if row is not None and row.status else "unread")
        if status == "reading":
            reading += 1
        elif status == "read":
            read += 1
        else:
            unread += 1
    return ok({"total": len(items), "unread": unread, "reading": reading, "read": read})


@router.get("/info/{book_id}")
def info(book_id: str, request: Request, db: DbSession, _perm=Depends(require_perm("book:read"))):
    item = book_library.resolve_item(request.app.state.settings, book_id)
    if item is None:
        return ok(None)
    settings = request.app.state.settings
    return ok(book_library.serialize(item, _get_progress(settings, db, item["r2Key"])))


@router.post("/update")
async def update(request: Request, db: DbSession, _perm=Depends(require_perm("book:edit"))):
    payload = await request.json() if request.headers.get("content-type") else {}
    payload = payload if isinstance(payload, dict) else {}
    item = book_library.resolve_item(request.app.state.settings, payload.get("id"))
    if item is not None and payload.get("status") is not None:
        status = str(payload.get("status") or "").strip()
        if status in ("unread", "reading", "read"):
            settings = request.app.state.settings
            want_finished = status == "read"
            if bool(item.get("finishedFolder")) != want_finished:
                new_key = book_library.key_for_name(item["filename"], want_finished)
                try:
                    object_storage.move_object(settings, item["r2Key"], new_key)
                except Exception as exc:
                    raise BusinessException(f"移动书籍失败：{exc}") from exc
                book_progress_store.rename_progress_key(
                    settings, db, item["r2Key"], new_key, book_library._id_for(new_key)
                )
                item = book_library.item_for_key(settings, new_key) or item
            patch = {"status": status}
            if status == "read":
                patch["progress"] = 100
            elif status == "unread":
                patch["progress"] = 0
            book_progress_store.upsert_progress(settings, db, item["r2Key"], item["id"], patch)
    return ok()


@router.post("/delete")
async def delete(request: Request, db: DbSession, _perm=Depends(require_perm("book:edit"))):
    settings = request.app.state.settings
    payload = await request.json() if request.headers.get("content-type") else {}
    payload = payload if isinstance(payload, dict) else {}
    item = book_library.resolve_item(settings, payload.get("id"))
    if item is not None:
        try:
            if object_storage.object_exists(settings, item["r2Key"]):
                object_storage.delete_object(settings, item["r2Key"])
        finally:
            book_progress_store.delete_progress(settings, db, item["r2Key"])
            try:
                book_service.purge_book(settings, item["id"])
            except Exception:
                pass
    return ok()


@router.post("/upload")
async def upload(request: Request, db: DbSession, _perm=Depends(require_perm("book:edit"))):
    settings = request.app.state.settings
    book_library.require_supported(settings)
    form = await request.form()
    file = form.get("file")
    if file is None:
        raise BusinessException("请选择 EPUB 或 PDF 文件")
    filename = (getattr(file, "filename", None) or "book.epub").strip()
    if not (filename.lower().endswith(".epub") or filename.lower().endswith(".pdf")):
        raise BusinessException("仅支持 EPUB 或 PDF 文件")
    data = await file.read()
    if not data:
        raise BusinessException("请选择 EPUB 或 PDF 文件")
    old_item = None
    book_id = form.get("bookId") or request.query_params.get("bookId")
    if book_id:
        old_item = book_library.resolve_item(settings, book_id)
        if old_item is None:
            raise BusinessException("书籍不存在")
    old_key = old_item["r2Key"] if old_item else None
    key = object_storage.reserve_object_key(settings, "book", filename, overwrite_key=old_key)
    try:
        object_storage.save_object(settings, key, data)
    except Exception as exc:
        raise BusinessException(f"上传失败：{exc}") from exc
    if old_item is not None:
        if old_key:
            book_progress_store.delete_progress(settings, db, old_key)
    if old_key and old_key != key:
        try:
            if object_storage.object_exists(settings, old_key):
                object_storage.delete_object(settings, old_key)
        except Exception:
            pass
    item = book_library.item_for_key(settings, key) or book_library.resolve_item(settings, book_library._id_for(key))
    progress = _get_progress(settings, db, key)
    return ok(book_library.serialize(item, progress), msg="已上传")


@router.get("/file/{book_id}")
def file_inline(book_id: str, request: Request, _perm=Depends(require_perm("book:read"))):
    settings = request.app.state.settings
    item = book_library.resolve_item(settings, book_id)
    if item is None:
        return Response(status_code=404)
    data = object_storage.read_object(settings, item["r2Key"])
    filename = item.get("filename") or f"{book_id}.epub"
    media_type = _media_type(filename)
    headers = {
        "Content-Disposition": _content_disposition("inline", filename),
        "Cache-Control": "private, max-age=86400",
        "X-Book-Version": item["version"],
        "ETag": f'"{item["version"]}"',
    }
    if item.get("size"):
        headers["Content-Length"] = str(item["size"])
    return Response(content=data, media_type=media_type, headers=headers)


@router.get("/download/{book_id}")
def download(book_id: str, request: Request, local: bool | None = None, _perm=Depends(require_perm("book:read"))):
    settings = request.app.state.settings
    item = book_library.resolve_item(settings, book_id)
    if item is None:
        return Response(status_code=404)
    filename = item.get("filename") or f"{book_id}.epub"
    data = None
    if local:
        source = book_service.local_source_file(settings, book_library.to_object(item))
        if source is not None:
            data = source.read_bytes()
    if data is None:
        data = object_storage.read_object(settings, item["r2Key"])
    headers = {
        "Content-Disposition": _content_disposition("attachment", filename),
        "X-Book-Version": item["version"],
        "ETag": f'"{item["version"]}"',
    }
    if item.get("size"):
        headers["Content-Length"] = str(item["size"])
    return Response(content=data, media_type=_media_type(filename), headers=headers)


@router.get("/open/{book_id}")
def open_book(book_id: str, request: Request, _perm=Depends(require_perm("book:read"))):
    settings = request.app.state.settings
    item = book_library.resolve_item(settings, book_id)
    if item is None:
        raise BusinessException("书籍不存在")
    if not str(item.get("filename") or "").lower().endswith(".epub"):
        raise BusinessException("当前仅支持在线阅读 EPUB 文件，PDF 可下载后查看")
    try:
        directory = book_service.ensure_prepared(settings, book_library.to_object(item))
        with zipfile.ZipFile(directory / "source.epub") as zf:
            opf_path = book_service.resolve_opf_path(zf)
        return ok({"version": item["version"], "opfPath": opf_path})
    except ValueError as exc:
        raise BusinessException(str(exc)) from exc
    except Exception as exc:
        raise BusinessException(f"打开失败：{exc}") from exc


@router.get("/resource/{book_id}/{version}/{rel_path:path}")
def resource(
    book_id: str,
    version: str,
    rel_path: str,
    request: Request,
    _perm=Depends(require_perm("book:read")),
):
    settings = request.app.state.settings
    item = book_library.resolve_item(settings, book_id)
    if item is None:
        return Response(status_code=404)
    try:
        payload, mime = book_service.read_resource(settings, book_library.to_object(item), version, rel_path)
    except FileNotFoundError:
        return Response(status_code=404)
    except ValueError:
        return Response(status_code=400)
    except Exception:
        return Response(status_code=500)
    return Response(
        content=payload,
        media_type=mime,
        headers={"Cache-Control": "private, max-age=31536000, immutable"},
    )


@router.post("/reading/{book_id}")
def mark_reading(book_id: str, request: Request, db: DbSession, _perm=Depends(require_perm("book:read"))):
    import time as _time

    item = book_library.resolve_item(request.app.state.settings, book_id)
    if item is not None:
        existing = _get_progress(request.app.state.settings, db, item["r2Key"])
        patch = {"lastReadAt": int(_time.time() * 1000)}
        if ((existing.status if existing is not None else "unread") or "unread") == "unread":
            patch["status"] = "reading"
        book_progress_store.upsert_progress(request.app.state.settings, db, item["r2Key"], item["id"], patch)
    return ok()


@router.post("/progress/{book_id}")
async def progress(book_id: str, request: Request, db: DbSession, _perm=Depends(require_perm("book:read"))):
    import time as _time

    payload = await request.json() if request.headers.get("content-type") else {}
    payload = payload if isinstance(payload, dict) else {}
    pct = book_service.normalize_progress(payload.get("progress"))
    if pct is None:
        raise BusinessException("进度无效")
    item = book_library.resolve_item(request.app.state.settings, book_id)
    if item is not None:
        row = _get_progress(request.app.state.settings, db, item["r2Key"])
        patch = {"lastReadAt": int(_time.time() * 1000)}
        if (row is None or row.status != "read"):
            patch["progress"] = pct
        book_progress_store.upsert_progress(request.app.state.settings, db, item["r2Key"], item["id"], patch)
    return ok()


@router.post("/position/{book_id}")
async def position(book_id: str, request: Request, db: DbSession, _perm=Depends(require_perm("book:read"))):
    import time as _time

    payload = await request.json() if request.headers.get("content-type") else {}
    payload = payload if isinstance(payload, dict) else {}
    cfi = str(payload.get("cfi") or "").strip()
    if not cfi:
        raise BusinessException("阅读位置无效")
    cfi = cfi[:4000]
    version = payload.get("version")
    version = None if version is None else str(version).strip()
    chapter = payload.get("chapter")
    chapter = None if chapter is None else str(chapter).strip()[:1024]
    pct = book_service.normalize_progress(payload.get("progress"))
    if pct is None:
        raise BusinessException("进度无效")
    item = book_library.resolve_item(request.app.state.settings, book_id)
    if item is not None:
        row = _get_progress(request.app.state.settings, db, item["r2Key"])
        patch = {
            "readCfi": cfi,
            "readCfiVersion": version,
            "readChapter": chapter,
            "lastReadAt": int(_time.time() * 1000),
        }
        if (row is None or row.status != "read"):
            patch["progress"] = pct
        if ((row.status if row is not None else "unread") or "unread") == "unread":
            patch["status"] = "reading"
        book_progress_store.upsert_progress(request.app.state.settings, db, item["r2Key"], item["id"], patch)
    return ok()


@router.post("/removeSection/{book_id}")
async def remove_section(book_id: str, request: Request, db: DbSession, _perm=Depends(require_perm("book:edit"))):
    settings = request.app.state.settings
    item = book_library.resolve_item(settings, book_id)
    if item is None:
        raise BusinessException("书籍不存在")
    if not str(item.get("filename") or "").lower().endswith(".epub"):
        raise BusinessException("仅支持编辑 EPUB 文件")
    try:
        payload = await request.json()
    except Exception:
        payload = {}
    payload = payload if isinstance(payload, dict) else {}
    href = str(payload.get("href")).strip() if payload.get("href") is not None else None
    index = None
    if payload.get("index") is not None:
        try:
            index = int(payload.get("index"))
        except (TypeError, ValueError):
            index = None
    try:
        modified = book_service.remove_section(settings, book_library.to_object(item), href, index)
    except ValueError as exc:
        raise BusinessException(str(exc)) from exc
    try:
        object_storage.save_object(settings, item["r2Key"], modified)
    except Exception as exc:
        raise BusinessException(f"保存修改后的 EPUB 失败：{exc}") from exc
    progress = book_progress_store.upsert_progress(
        settings,
        db,
        item["r2Key"],
        item["id"],
        {"progress": 0, "readCfi": None, "readCfiVersion": None, "readChapter": None, "status": "unread", "lastReadAt": int(__import__('time').time()*1000)},
    )
    try:
        book_service.purge_book(settings, item["id"])
    except Exception:
        pass
    refreshed = book_library.resolve_item(settings, item["id"]) or item
    return ok(book_library.serialize(refreshed, progress), msg="已删除当前页")
