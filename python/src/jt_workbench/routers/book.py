from __future__ import annotations

import threading
import urllib.parse

from open_admin.core.tasklog import TaskLogContext, finish_task, start_task

from fastapi import APIRouter, Depends, Request, Response
from sqlalchemy import func, or_, select

from open_admin import (
    BusinessException,
    DbSession,
    get_current_user,
    ok,
    page_params,
    page_payload,
    require_perm,
    write_log,
)
from open_admin.core.utils import now
from open_admin.models import uuid7
from jt_workbench.models import Book
from jt_workbench.services import book as book_service
from jt_workbench.services import book_migration, object_storage

router = APIRouter(prefix="/book", dependencies=[Depends(get_current_user)])


def _content_disposition(kind: str, filename: str) -> str:
    return f"{kind}; filename*=UTF-8''{urllib.parse.quote(filename)}"


@router.post("/page")
async def page(request: Request, db: DbSession, _perm=Depends(require_perm("book:read"))):
    params = dict(request.query_params)
    try:
        body = await request.json()
        if isinstance(body, dict):
            params.update(body)
    except Exception:
        pass
    keyword = str(params.get("keyword") or "").strip()
    status = str(params.get("status") or "").strip()
    category = str(params.get("category") or "").strip()
    order = str(params.get("order") or "").strip()

    stmt = select(Book)
    if keyword:
        like = f"%{keyword}%"
        stmt = stmt.where(or_(Book.title.like(like), Book.publisher.like(like)))
    if status:
        stmt = stmt.where(Book.status == status)
    if category:
        stmt = stmt.where(Book.category == category)

    order_map = {
        "recent": (Book.update_time.desc(),),
        "lastRead": (Book.last_read_at.desc(),),
        "title": (Book.title.asc(),),
        "rating": (Book.rating.desc(),),
    }
    stmt = stmt.order_by(*(order_map.get(order) or (Book.update_time.desc(),)))

    page_no, size = page_params(request)
    if "size" not in request.query_params:
        size = 24
    total = db.scalar(select(func.count()).select_from(stmt.order_by(None).subquery())) or 0
    rows = db.execute(stmt.offset((page_no - 1) * size).limit(size)).scalars().all()
    content = [book_service.serialize_book(row) for row in rows]
    return ok(page_payload(content, int(total), page_no, size))


@router.get("/stats")
def stats(db: DbSession, _perm=Depends(require_perm("book:read"))):
    total = db.scalar(select(func.count()).select_from(Book)) or 0
    unread = db.scalar(
        select(func.count()).select_from(Book).where(or_(Book.status == "unread", Book.status.is_(None)))
    ) or 0
    reading = db.scalar(select(func.count()).select_from(Book).where(Book.status == "reading")) or 0
    read = db.scalar(select(func.count()).select_from(Book).where(Book.status == "read")) or 0
    return ok({"total": int(total), "unread": int(unread), "reading": int(reading), "read": int(read)})


@router.get("/categories")
def categories(db: DbSession, _perm=Depends(require_perm("book:read"))):
    rows = db.execute(select(Book.category).distinct()).scalars().all()
    return ok(sorted(cat for cat in rows if cat and str(cat).strip()))


@router.post("/storage/migrate")
async def migrate_storage(request: Request, db: DbSession, _perm=Depends(require_perm("book:edit"))):
    """后台把旧存储中的书籍复制到百度网盘并切换 r2_key；默认保留旧文件。"""
    settings = request.app.state.settings
    if object_storage.backend_type(settings) != "BAIDU":
        raise BusinessException("请先将「系统参数 → 存储设置 → 默认存储后端」切换为 BAIDU")
    if book_migration.is_migrating():
        raise BusinessException("已有书库迁移任务在执行")
    payload = await request.json() if request.headers.get("content-type") else {}
    payload = payload if isinstance(payload, dict) else {}
    try:
        limit = max(0, int(payload.get("limit") or 0))
    except (TypeError, ValueError) as exc:
        raise BusinessException("limit 参数无效") from exc
    delete_source = bool(payload.get("deleteSource"))
    log_id = uuid7()
    start_task(db, log_id, "book-storage-migrate", "书库迁移到百度网盘", "book:edit")
    db.commit()
    session_factory = request.app.state.session_factory

    def worker():
        with session_factory() as worker_db:
            logger = TaskLogContext(settings, worker_db, log_id)
            try:
                book_migration.migrate_legacy_books(
                    settings,
                    worker_db,
                    logger,
                    limit=limit,
                    delete_source=delete_source,
                )
                finish_task(worker_db, log_id, True)
                worker_db.commit()
            except Exception as exc:
                try:
                    worker_db.rollback()
                except Exception:
                    pass
                finish_task(worker_db, log_id, False, str(exc))
                worker_db.commit()

    threading.Thread(target=worker, name=f"book-migrate-{log_id[:6]}", daemon=True).start()
    return ok({"logId": log_id}, msg="已开始书库迁移，可在后台任务中查看进度")


@router.get("/info/{book_id}")
def info(book_id: str, db: DbSession, _perm=Depends(require_perm("book:read"))):
    row = db.get(Book, book_id)
    return ok(book_service.serialize_book(row)) if row is not None else ok(None)


def _apply_book_fields(row: Book, payload: dict) -> None:
    mapping = {
        "isbn": "isbn",
        "title": "title",
        "author": "author",
        "summary": "summary",
        "publisher": "publisher",
        "pubYear": "pub_year",
        "coverUrl": "cover_url",
        "format": "format",
        "status": "status",
        "progress": "progress",
        "readMinutes": "read_minutes",
        "category": "category",
        "rating": "rating",
        "doubanId": "douban_id",
        "doubanUrl": "douban_url",
        "filename": "filename",
        "fmt": "fmt",
        "size": "size",
        "readCfi": "read_cfi",
        "readCfiVersion": "read_cfi_version",
        "readChapter": "read_chapter",
    }
    for key, attr in mapping.items():
        if key in payload:
            setattr(row, attr, payload.get(key))


@router.post("/create")
async def create(request: Request, db: DbSession, _perm=Depends(require_perm("book:edit"))):
    payload = await request.json()
    payload = payload if isinstance(payload, dict) else {}
    current = now()
    row = Book(id=uuid7(), create_time=current, update_time=current)
    _apply_book_fields(row, payload)
    if row.status is None:
        row.status = "unread"
    db.add(row)
    db.flush()
    return ok(book_service.serialize_book(row))


@router.post("/update")
async def update(request: Request, db: DbSession, _perm=Depends(require_perm("book:edit"))):
    payload = await request.json()
    payload = payload if isinstance(payload, dict) else {}
    row = db.get(Book, str(payload.get("id"))) if payload.get("id") else None
    if row is not None:
        for key in (
            "title",
            "author",
            "isbn",
            "publisher",
            "pubYear",
            "coverUrl",
            "summary",
            "doubanId",
            "doubanUrl",
            "format",
            "category",
            "rating",
            "status",
            "readMinutes",
            "progress",
        ):
            if key in payload and payload.get(key) is not None:
                _apply_book_fields(row, {key: payload.get(key)})
        row.update_time = now()
        db.flush()
    return ok()


@router.post("/delete")
async def delete(request: Request, db: DbSession, _perm=Depends(require_perm("book:edit"))):
    payload = await request.json() if request.headers.get("content-type") else {}
    payload = payload if isinstance(payload, dict) else {}
    book_id = payload.get("id")
    row = db.get(Book, str(book_id)) if book_id else None
    if row is not None:
        r2_key = row.r2_key
        book_service.purge_book(request.app.state.settings, row.id)
        db.delete(row)
        db.flush()
        if r2_key:
            object_storage.delete_object(request.app.state.settings, r2_key)
    return ok()


@router.get("/douban/preview/{book_id}")
def douban_preview(book_id: str, db: DbSession, _perm=Depends(require_perm("book:edit"))):
    row = db.get(Book, book_id)
    if row is None:
        raise BusinessException("书籍不存在")
    try:
        data = book_service.douban_lookup(row)
    except ValueError as exc:
        raise BusinessException(str(exc)) from exc
    except Exception as exc:
        raise BusinessException(f"同步豆瓣信息失败：{exc}") from exc
    cover = data.get("coverUrl")
    if isinstance(cover, str) and book_service.is_allowed_douban_cover(cover):
        data["originalCoverUrl"] = cover
        data["coverUrl"] = "/api/book/cover/proxy?url=" + urllib.parse.quote(cover)
    return ok(data)


@router.get("/cover/proxy")
def cover_proxy(url: str, _perm=Depends(require_perm("book:read"))):
    if not book_service.is_allowed_douban_cover(url):
        return Response(status_code=400)
    try:
        content, content_type = book_service.fetch_cover(url)
    except Exception:
        return Response(status_code=502)
    return Response(
        content=content,
        media_type=content_type,
        headers={"Cache-Control": "public, max-age=86400"},
    )


@router.post("/upload")
async def upload(request: Request, db: DbSession, _perm=Depends(require_perm("book:edit"))):
    settings = request.app.state.settings
    form = await request.form()
    file = form.get("file")
    if file is None:
        raise BusinessException("请选择 EPUB 文件")
    filename = getattr(file, "filename", None) or "book.epub"
    filename = filename.strip()
    if not filename.lower().endswith(".epub"):
        raise BusinessException("仅支持 EPUB 文件")
    data = await file.read()
    if not data:
        raise BusinessException("请选择 EPUB 文件")

    book_id = form.get("bookId") or request.query_params.get("bookId")
    row = db.get(Book, str(book_id)) if book_id else None
    if book_id and row is None:
        raise BusinessException("书籍不存在")

    old_key = row.r2_key if row is not None else None
    key = object_storage.reserve_object_key(settings, "book", filename, overwrite_key=old_key)
    try:
        object_storage.save_object(settings, key, data)
    except Exception as exc:
        raise BusinessException(f"上传失败：{exc}") from exc

    current = now()
    if row is None:
        row = Book(
            id=uuid7(),
            title=book_service.title_from_filename(filename),
            status="unread",
            progress=0,
            create_time=current,
        )
        try:
            meta = book_service._parse_opf_metadata_from_bytes(data)
            meta_attrs = {
                "title": "title",
                "author": "author",
                "publisher": "publisher",
                "summary": "summary",
                "isbn": "isbn",
                "pubYear": "pub_year",
            }
            for keyname, value in meta.items():
                if value and keyname in meta_attrs:
                    setattr(row, meta_attrs[keyname], value)
        except Exception:
            pass
    row.r2_key = key
    row.filename = filename
    row.fmt = "epub"
    row.format = "epub"
    row.size = len(data)
    row.read_cfi = None
    row.read_cfi_version = None
    row.update_time = current
    db.add(row)
    db.flush()

    try:
        book_service.purge_book(settings, row.id)
    except Exception:
        pass
    try:
        book_service.prime_from_bytes(settings, row, data)
    except Exception:
        pass
    if old_key and old_key != key:
        object_storage.delete_object(settings, old_key)
    write_log(db, "书架-上传", f"上传 EPUB「{row.title or filename}」", request=request)
    return ok(book_service.serialize_book(row), msg="已上传")


@router.get("/file/{book_id}")
def file_inline(book_id: str, request: Request, db: DbSession, _perm=Depends(require_perm("book:read"))):
    row = db.get(Book, book_id)
    if row is None or not row.r2_key:
        return Response(status_code=404)
    data = book_service.download_bytes(request.app.state.settings, row)
    filename = row.filename or f"{book_id}.epub"
    media_type = "application/epub+zip" if filename.lower().endswith(".epub") else "application/octet-stream"
    version = book_service.version_of(row)
    headers = {
        "Content-Disposition": _content_disposition("inline", filename),
        "Cache-Control": "private, max-age=86400",
        "X-Book-Version": version,
        "ETag": f'"{version}"',
    }
    if row.size and row.size > 0:
        headers["Content-Length"] = str(row.size)
    return Response(content=data, media_type=media_type, headers=headers)


@router.get("/download/{book_id}")
def download(
    book_id: str,
    request: Request,
    db: DbSession,
    local: bool | None = None,
    _perm=Depends(require_perm("book:read")),
):
    settings = request.app.state.settings
    row = db.get(Book, book_id)
    if row is None or not row.r2_key:
        return Response(status_code=404)
    filename = book_service.download_filename(row)
    data = None
    if local:
        source = book_service.local_source_file(settings, row)
        if source is not None:
            data = source.read_bytes()
    if data is None:
        data = book_service.download_bytes(settings, row)
    version = book_service.version_of(row)
    headers = {
        "Content-Disposition": _content_disposition("attachment", filename),
        "X-Book-Version": version,
        "ETag": f'"{version}"',
    }
    if row.size and row.size > 0:
        headers["Content-Length"] = str(row.size)
    return Response(content=data, media_type="application/epub+zip", headers=headers)


@router.get("/open/{book_id}")
def open_book(book_id: str, request: Request, db: DbSession, _perm=Depends(require_perm("book:read"))):
    settings = request.app.state.settings
    row = db.get(Book, book_id)
    if row is None:
        raise BusinessException("书籍不存在")
    if not row.r2_key:
        raise BusinessException("这本书还没有上传 EPUB 文件，回书架点「上传」后即可阅读。")
    try:
        directory = book_service.ensure_prepared(settings, row)
        import zipfile

        with zipfile.ZipFile(directory / "source.epub") as zf:
            opf_path = book_service.resolve_opf_path(zf)
        return ok(
            {
                "version": book_service.version_of(row),
                "opfPath": opf_path,
                "editable": True,
            }
        )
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
    db: DbSession,
    _perm=Depends(require_perm("book:read")),
):
    settings = request.app.state.settings
    row = db.get(Book, book_id)
    if row is None or not row.r2_key:
        return Response(status_code=404)
    try:
        payload, mime = book_service.read_resource(settings, row, version, rel_path)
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
def mark_reading(book_id: str, db: DbSession, _perm=Depends(require_perm("book:read"))):
    import time as _time

    row = db.get(Book, book_id)
    if row is not None:
        row.last_read_at = int(_time.time() * 1000)
        if row.status == "unread":
            row.status = "reading"
        db.flush()
    return ok()


@router.post("/progress/{book_id}")
async def progress(book_id: str, request: Request, db: DbSession, _perm=Depends(require_perm("book:read"))):
    import time as _time

    payload = await request.json() if request.headers.get("content-type") else {}
    payload = payload if isinstance(payload, dict) else {}
    pct = book_service.normalize_progress(payload.get("progress"))
    if pct is None:
        raise BusinessException("进度无效")
    row = db.get(Book, book_id)
    if row is not None and row.status != "read":
        row.progress = pct
        row.last_read_at = int(_time.time() * 1000)
        db.flush()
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
    row = db.get(Book, book_id)
    if row is not None:
        row.read_cfi = cfi
        row.read_cfi_version = version
        row.read_chapter = chapter
        row.last_read_at = int(_time.time() * 1000)
        if row.status != "read":
            row.progress = pct
        if row.status == "unread":
            row.status = "reading"
        db.flush()
    return ok()


@router.post("/removeSection/{book_id}")
async def remove_section(book_id: str, request: Request, db: DbSession, _perm=Depends(require_perm("book:edit"))):
    settings = request.app.state.settings
    row = db.get(Book, book_id)
    if row is None:
        raise BusinessException("书籍不存在")
    if not row.r2_key:
        raise BusinessException("这本书还没有 EPUB 文件")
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
        modified = book_service.remove_section(settings, row, href, index)
    except ValueError as exc:
        raise BusinessException(str(exc)) from exc
    old_key = row.r2_key
    filename = row.filename or "book.epub"
    new_key = object_storage.reserve_object_key(settings, "book", filename, overwrite_key=old_key)
    try:
        object_storage.save_object(settings, new_key, modified)
    except Exception as exc:
        raise BusinessException(f"保存修改后的 EPUB 失败：{exc}") from exc
    row.r2_key = new_key
    row.size = len(modified)
    row.read_cfi = None
    row.read_cfi_version = None
    row.progress = 0
    row.update_time = now()
    db.flush()
    try:
        book_service.purge_book(settings, row.id)
    except Exception:
        pass
    if old_key and old_key != new_key:
        object_storage.delete_object(settings, old_key)
    write_log(db, "书架-删除章节", f"删除 EPUB 内容页「{row.title or ''}」", request=request)
    return ok(book_service.serialize_book(row), msg="已删除当前页")
