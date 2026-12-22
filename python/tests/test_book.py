from __future__ import annotations

import io
import json
import zipfile

import httpx
import pytest

from jt_workbench.services import baidu_pan
from test_music_baidu_storage import FakeBaidu, _build_client, _set_token


def _epub_bytes() -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as zf:
        zf.writestr("mimetype", "application/epub+zip")
        zf.writestr(
            "META-INF/container.xml",
            """<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>""",
        )
        zf.writestr(
            "OEBPS/content.opf",
            """<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>测试之书</dc:title></metadata>
  <manifest>
    <item id="c1" href="chapter1.xhtml" media-type="application/xhtml+xml"/>
    <item id="c2" href="chapter2.xhtml" media-type="application/xhtml+xml"/>
    <item id="css" href="style.css" media-type="text/css"/>
  </manifest>
  <spine><itemref idref="c1"/><itemref idref="c2"/></spine>
</package>""",
        )
        zf.writestr("OEBPS/chapter1.xhtml", "<html><body><p>第一章\x00内容</p></body></html>")
        zf.writestr("OEBPS/chapter2.xhtml", "<html><body><p>第二章广告</p></body></html>")
        zf.writestr("OEBPS/style.css", "body{color:red}")
    return buffer.getvalue()


@pytest.fixture
def fake_baidu(monkeypatch, tmp_path):
    fake = FakeBaidu()
    monkeypatch.setenv("SYS_STORAGE_BACKEND", "BAIDU")
    monkeypatch.setenv("SYS_FILE_BAIDU_APP_KEY", "test-app-key")
    monkeypatch.setenv("SYS_FILE_BAIDU_SECRET_KEY", "test-secret-key")
    monkeypatch.setenv("SYS_FILE_BAIDU_APP_NAME", "music-test-app")
    monkeypatch.setenv("SYS_FILE_BAIDU_REDIRECT_URI", "https://jt.example.com/api/storage/baidu/oauth/callback")
    monkeypatch.setattr(baidu_pan, "_HTTP_TRANSPORT", httpx.MockTransport(fake.handler))
    baidu_pan._ensured_dirs.clear()
    yield fake
    monkeypatch.setattr(baidu_pan, "_HTTP_TRANSPORT", None)
    baidu_pan._ensured_dirs.clear()


def test_book_directory_upload_read_progress_and_delete(fake_baidu, tmp_path):
    app, client = _build_client(tmp_path)
    try:
        _set_token(client)
        payload = _epub_bytes()
        body = client.post(
            "/api/book/upload",
            files={"file": ("测试之书.epub", payload, "application/epub+zip")},
        ).json()
        assert body["success"] is True, body
        book = body["data"]
        book_id = book["id"]
        assert book["title"] == "测试之书"
        assert book["r2Key"] == "baidu:书籍/测试之书.epub"
        assert book["status"] == "unread"
        assert book["size"] == len(payload)
        assert book["version"].startswith("baidu-")
        assert fake_baidu.files["/apps/music-test-app/书籍/测试之书.epub"] == payload

        stats = client.get("/api/book/stats").json()["data"]
        assert stats["total"] == 1 and stats["unread"] == 1
        page = client.post("/api/book/page", params={"page": 1, "size": 24}).json()["data"]
        assert page["totalElements"] == 1
        assert page["content"][0]["title"] == "测试之书"

        opened = client.get(f"/api/book/open/{book_id}").json()["data"]
        assert opened["opfPath"] == "OEBPS/content.opf"
        assert "editable" not in opened
        version = opened["version"]
        assert book["version"] == version
        chapter = client.get(f"/api/book/resource/{book_id}/{version}/OEBPS/chapter1.xhtml")
        assert chapter.status_code == 200 and "第一章" in chapter.text and "\x00" not in chapter.text
        css = client.get(f"/api/book/resource/{book_id}/{version}/OEBPS/style.css")
        assert css.status_code == 200 and css.text == "body{color:red}"
        assert client.get(f"/api/book/resource/{book_id}/{version}/missing.xhtml").status_code == 404

        inline = client.get(f"/api/book/file/{book_id}")
        assert inline.status_code == 200 and inline.content == payload
        assert inline.headers["x-book-version"] == version
        downloaded = client.get(f"/api/book/download/{book_id}")
        assert downloaded.status_code == 200 and downloaded.content == payload

        assert client.post(f"/api/book/reading/{book_id}").json()["success"] is True
        assert client.get(f"/api/book/info/{book_id}").json()["data"]["status"] == "reading"
        assert client.post(f"/api/book/progress/{book_id}", json={"progress": 35}).json()["success"] is True
        assert client.post(
            f"/api/book/position/{book_id}",
            json={"cfi": "epubcfi(/6/4!/4/2)", "version": version, "chapter": "第一章", "progress": 40},
        ).json()["success"] is True
        detail = client.get(f"/api/book/info/{book_id}").json()["data"]
        assert detail["progress"] == 40
        assert detail["readCfi"].startswith("epubcfi")

        # 标记已读后移动到网盘「书籍/已读完」目录，并迁移阅读进度 key
        assert client.post("/api/book/update", json={"id": book_id, "status": "read"}).json()["success"] is True
        moved_remote = "/apps/music-test-app/书籍/已读完/测试之书.epub"
        assert moved_remote in fake_baidu.files
        assert "/apps/music-test-app/书籍/测试之书.epub" not in fake_baidu.files
        assert client.get(f"/api/book/info/{book_id}").json()["data"] is None
        page = client.post("/api/book/page", params={"page": 1, "size": 24}).json()["data"]
        assert page["totalElements"] == 1
        moved = page["content"][0]
        assert moved["title"] == "测试之书"
        assert moved["r2Key"] == "baidu:书籍/已读完/测试之书.epub"
        assert moved["status"] == "read" and moved["progress"] == 100
        assert moved["readCfi"].startswith("epubcfi")
        assert client.get("/api/book/file/" + moved["id"]).content == payload

        # 标记未读后移回书籍根目录
        assert client.post("/api/book/update", json={"id": moved["id"], "status": "unread"}).json()["success"] is True
        assert "/apps/music-test-app/书籍/测试之书.epub" in fake_baidu.files
        assert moved_remote not in fake_baidu.files
        restored = client.post("/api/book/page", params={"page": 1, "size": 24}).json()["data"]["content"][0]
        assert restored["id"] == book_id and restored["status"] == "unread" and restored["progress"] == 0

        assert client.post("/api/book/delete", json={"id": book_id}).json()["success"] is True
        assert "/apps/music-test-app/书籍/测试之书.epub" not in fake_baidu.files
        assert client.get(f"/api/book/info/{book_id}").json()["data"] is None
    finally:
        client.__exit__(None, None, None)


def test_book_storage_generic_direct_upload_and_ticket(fake_baidu, tmp_path):
    app, client = _build_client(tmp_path)
    try:
        _set_token(client)
        epub = _epub_bytes()
        prepared = client.post(
            "/api/storage/baidu/upload/prepare",
            json={"area": "book", "filename": "直连书.epub", "size": len(epub)},
        ).json()
        assert prepared["success"] is True, prepared
        info = prepared["data"]
        assert info["supported"] is True
        assert info["area"] == "book"
        assert info["objectName"] == "baidu:书籍/直连书.epub"
        assert info["remotePath"] == "/apps/music-test-app/书籍/直连书.epub"

        fake_baidu.files[info["remotePath"]] = epub
        completed = client.post(
            "/api/storage/baidu/upload/complete",
            json={"uploadId": info["uploadId"]},
        ).json()
        assert completed["success"] is True, completed
        book = completed["data"]["item"]
        assert book["title"] == "直连书"
        assert book["format"] == "epub"

        ticket_resp = client.post(
            "/api/storage/baidu/ticket",
            json={"area": "book", "id": book["id"]},
        ).json()
        assert ticket_resp["success"] is True, ticket_resp
        ticket = ticket_resp["data"]
        assert ticket["supported"] is True
        assert ticket["version"] == book["version"]
        assert ticket["filename"] == "直连书.epub"
        with httpx.Client(transport=httpx.MockTransport(fake_baidu.handler)) as dl:
            downloaded = dl.get(ticket["url"], headers=ticket["headers"])
            assert downloaded.status_code == 200
            assert downloaded.content == epub
    finally:
        client.__exit__(None, None, None)


def test_book_remove_section(fake_baidu, tmp_path):
    app, client = _build_client(tmp_path)
    try:
        _set_token(client)
        payload = _epub_bytes()
        book = client.post(
            "/api/book/upload",
            files={"file": ("有广告.epub", payload, "application/epub+zip")},
        ).json()["data"]
        book_id = book["id"]
        removed = client.post(f"/api/book/removeSection/{book_id}", json={"href": "chapter2.xhtml"}).json()
        assert removed["success"] is True, removed
        assert removed["data"]["progress"] == 0
        opened2 = client.get(f"/api/book/open/{book_id}").json()["data"]
        assert client.get(f"/api/book/resource/{book_id}/{opened2['version']}/OEBPS/chapter2.xhtml").status_code == 404
    finally:
        client.__exit__(None, None, None)


def test_book_direct_netdisk_scan_and_progress_only(fake_baidu, tmp_path):
    app, client = _build_client(tmp_path)
    try:
        _set_token(client)
        epub = _epub_bytes()
        remote = "/apps/music-test-app/书籍/网盘直传之书.epub"
        fake_baidu.files[remote] = epub
        page = client.post("/api/book/page", params={"page": 1, "size": 24}).json()["data"]
        assert page["totalElements"] == 1
        item = page["content"][0]
        assert item["title"] == "网盘直传之书"
        assert item["r2Key"] == "baidu:书籍/网盘直传之书.epub"
        assert "author" not in item and "coverUrl" not in item and "doubanId" not in item
        assert item["status"] == "unread"
        assert client.get(f"/api/book/file/{item['id']}").content == epub
        assert client.get("/api/book/cover/proxy", params={"url": "https://img1.doubanio.com/cover.jpg"}).status_code == 404
        assert client.post("/api/book/create").status_code in (404, 405)
        assert client.get("/api/book/categories").status_code == 404

        # 阅读进度写入独立 book_progress 表，不改变书籍记录
        assert client.post(f"/api/book/reading/{item['id']}").json()["success"] is True
        assert client.post(
            f"/api/book/position/{item['id']}",
            json={"cfi": "epubcfi(/6/4!/4/2)", "version": item["version"], "chapter": "第一章", "progress": 42},
        ).json()["success"] is True
        detail = client.get(f"/api/book/info/{item['id']}").json()["data"]
        assert detail["progress"] == 42
        assert detail["readCfi"].startswith("epubcfi")
        assert detail["title"] == "网盘直传之书"
        from jt_workbench.models import BookProgress

        with app.state.session_factory() as db:
            rows = db.query(BookProgress).all()
            assert len(rows) == 1
            assert rows[0].book_key == item["r2Key"]
            assert "book" not in db.get_bind().dialect.get_table_names(db.connection())

        # 进度已写入网盘侧车；清空数据库镜像后仍能从侧车读回（以网盘为准）
        sidecar = json.loads(fake_baidu.files["/apps/music-test-app/书籍/.jt/book-progress.json"])
        assert sidecar["items"][item["r2Key"]]["progress"] == 42
        with app.state.session_factory() as db:
            db.query(BookProgress).delete()
            db.commit()
        detail_after = client.get(f"/api/book/info/{item['id']}").json()["data"]
        assert detail_after["progress"] == 42
        assert detail_after["readCfi"].startswith("epubcfi")

        # 直接在网盘删除后列表与信息立即消失
        fake_baidu.files.pop(remote)
        assert client.post("/api/book/page", params={"page": 1, "size": 24}).json()["data"]["totalElements"] == 0
        assert client.get(f"/api/book/info/{item['id']}").json()["data"] is None
    finally:
        client.__exit__(None, None, None)


def test_legacy_book_progress_migrates_and_drops_old_tables(fake_baidu, tmp_path):
    from sqlalchemy import text

    from jt_workbench.models import BookProgress
    from jt_workbench.services.book_progress import migrate_legacy_progress

    app, client = _build_client(tmp_path)
    try:
        settings = app.state.settings
        with app.state.session_factory() as db:
            db.execute(text("""CREATE TABLE book (
                id VARCHAR(64) PRIMARY KEY, title VARCHAR(255), author VARCHAR(255),
                status VARCHAR(255), progress INTEGER, r2_key VARCHAR(1024),
                filename VARCHAR(1024), read_cfi TEXT, read_cfi_version TEXT,
                read_chapter VARCHAR(1024), last_read_at BIGINT, finished_at BIGINT,
                update_time DATETIME
            )"""))
            db.execute(text("""CREATE TABLE music (id VARCHAR(64) PRIMARY KEY, title VARCHAR(255))"""))
            db.execute(text("""CREATE TABLE music_lyric (id VARCHAR(64) PRIMARY KEY, lrc_key VARCHAR(1024))"""))
            db.execute(text("""INSERT INTO book (id, title, status, progress, r2_key, filename, read_cfi,
                read_cfi_version, read_chapter, last_read_at)
                VALUES ('old-id', '旧书', 'reading', 66, 'baidu:书籍/旧书.epub', '旧书.epub',
                        'epubcfi(/6/4!/4/2)', 'v1', '第二章', 1700000000000)"""))
            db.commit()
            migrated = migrate_legacy_progress(db, settings)
            db.commit()
            assert migrated == 1
            row = db.get(BookProgress, "baidu:书籍/旧书.epub")
            assert row is not None
            assert row.progress == 66
            assert row.read_cfi == "epubcfi(/6/4!/4/2)"
            assert row.read_chapter == "第二章"
            assert row.last_read_at == 1700000000000
            tables = set(db.get_bind().dialect.get_table_names(db.connection()))
            assert "book" not in tables
            assert "music" not in tables
            assert "music_lyric" not in tables
            # 再次执行幂等
            assert migrate_legacy_progress(db, settings) == 0
            db.commit()
    finally:
        client.__exit__(None, None, None)


def test_book_pdf_upload_scan_download_and_open_guard(fake_baidu, tmp_path):
    app, client = _build_client(tmp_path)
    try:
        _set_token(client)
        pdf = b"%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n"
        uploaded = client.post(
            "/api/book/upload",
            files={"file": ("网盘指南.pdf", pdf, "application/pdf")},
        ).json()
        assert uploaded["success"] is True, uploaded
        book = uploaded["data"]
        assert book["format"] == "pdf"
        assert book["title"] == "网盘指南"
        assert book["r2Key"] == "baidu:书籍/网盘指南.pdf"
        assert fake_baidu.files["/apps/music-test-app/书籍/网盘指南.pdf"] == pdf

        page = client.post("/api/book/page", params={"page": 1, "size": 24}).json()["data"]
        assert page["totalElements"] == 1
        assert page["content"][0]["format"] == "pdf"

        inline = client.get(f"/api/book/file/{book['id']}")
        assert inline.status_code == 200
        assert inline.content == pdf
        assert inline.headers["content-type"].startswith("application/pdf")

        downloaded = client.get(f"/api/book/download/{book['id']}")
        assert downloaded.status_code == 200
        assert downloaded.content == pdf
        assert downloaded.headers["content-type"].startswith("application/pdf")

        opened = client.get(f"/api/book/open/{book['id']}").json()
        assert opened["success"] is False
        assert "PDF" in opened["message"]

        invalid = client.post(
            "/api/book/upload",
            files={"file": ("note.txt", b"hello", "text/plain")},
        ).json()
        assert invalid["success"] is False
    finally:
        client.__exit__(None, None, None)
