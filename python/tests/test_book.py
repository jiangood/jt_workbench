from __future__ import annotations

import io
import zipfile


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
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>测试之书</dc:title>
    <dc:creator>作者甲</dc:creator>
    <dc:creator>作者乙</dc:creator>
    <dc:publisher>测试出版社</dc:publisher>
    <dc:description>&lt;p&gt;一本测试书&lt;/p&gt;</dc:description>
    <dc:identifier id="bookid">9781234567890</dc:identifier>
    <dc:date>2024-05</dc:date>
  </metadata>
  <manifest>
    <item id="c1" href="chapter1.xhtml" media-type="application/xhtml+xml"/>
    <item id="c2" href="chapter2.xhtml" media-type="application/xhtml+xml"/>
    <item id="css" href="style.css" media-type="text/css"/>
  </manifest>
  <spine><itemref idref="c1"/><itemref idref="c2"/></spine>
</package>""",
        )
        zf.writestr(
            "OEBPS/chapter1.xhtml",
            "<html xmlns='http://www.w3.org/1999/xhtml'><body><p>第一章\x00内容</p></body></html>",
        )
        zf.writestr(
            "OEBPS/chapter2.xhtml",
            "<html xmlns='http://www.w3.org/1999/xhtml'><body><p>第二章广告</p></body></html>",
        )
        zf.writestr("OEBPS/style.css", "body{color:red}")
    return buffer.getvalue()


def test_book_upload_read_and_remove_section(client):
    payload = _epub_bytes()
    resp = client.post(
        "/api/book/upload",
        files={"file": ("测试之书.epub", payload, "application/epub+zip")},
    )
    body = resp.json()
    assert body["success"] is True, body
    book = body["data"]
    book_id = book["id"]
    assert book["title"] == "测试之书"
    assert book["author"] == "作者甲 / 作者乙"
    assert book["publisher"] == "测试出版社"
    assert book["pubYear"] == "2024-05"
    assert book["isbn"] == "9781234567890"
    assert book["summary"] == "一本测试书"
    assert book["status"] == "unread"
    assert book["size"] == len(payload)
    assert book["version"]

    stats = client.get("/api/book/stats").json()["data"]
    assert stats["total"] == 1 and stats["unread"] == 1

    page = client.post("/api/book/page", params={"page": 1, "size": 24}).json()["data"]
    assert page["totalElements"] == 1
    assert page["content"][0]["title"] == "测试之书"

    opened = client.get(f"/api/book/open/{book_id}").json()["data"]
    assert opened["opfPath"] == "OEBPS/content.opf"
    assert opened["editable"] is True
    version = opened["version"]
    assert book["version"] == version

    chapter = client.get(f"/api/book/resource/{book_id}/{version}/OEBPS/chapter1.xhtml")
    assert chapter.status_code == 200
    assert "第一章" in chapter.text
    assert "\x00" not in chapter.text
    css = client.get(f"/api/book/resource/{book_id}/{version}/OEBPS/style.css")
    assert css.status_code == 200 and css.text == "body{color:red}"
    assert client.get(f"/api/book/resource/{book_id}/{version}/missing.xhtml").status_code == 404

    inline = client.get(f"/api/book/file/{book_id}")
    assert inline.status_code == 200 and inline.content[:2] == b"PK"
    assert inline.headers["x-book-version"] == version
    assert inline.headers["etag"] == f'"{version}"'
    downloaded = client.get(f"/api/book/download/{book_id}")
    assert downloaded.status_code == 200
    assert "attachment" in downloaded.headers["content-disposition"]
    assert downloaded.headers["x-book-version"] == version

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

    removed = client.post(f"/api/book/removeSection/{book_id}", json={"href": "chapter2.xhtml"}).json()
    assert removed["success"] is True, removed
    assert removed["data"]["readCfi"] is None
    assert removed["data"]["progress"] == 0
    opened2 = client.get(f"/api/book/open/{book_id}").json()["data"]
    assert opened2["version"] != version
    assert removed["data"]["version"] == opened2["version"]
    assert client.get(f"/api/book/resource/{book_id}/{opened2['version']}/OEBPS/chapter2.xhtml").status_code == 404
    inline2 = client.get(f"/api/book/file/{book_id}")
    assert inline2.headers["x-book-version"] == opened2["version"]

    updated = client.post("/api/book/update", json={"id": book_id, "title": "改名", "category": "小说"}).json()
    assert updated["success"] is True
    assert client.get(f"/api/book/info/{book_id}").json()["data"]["title"] == "改名"
    assert "小说" in client.get("/api/book/categories").json()["data"]

    assert client.post("/api/book/delete", json={"id": book_id}).json()["success"] is True
    assert client.get(f"/api/book/info/{book_id}").json()["data"] is None


def test_legacy_cover_url_is_normalized(client):
    created = client.post(
        "/api/book/create",
        json={
            "title": "旧封面书",
            "coverUrl": "/admin/book/cover/proxy?url=https%3A%2F%2Fimg9.doubanio.com%2Fx.jpg",
            "status": "reading",
        },
    ).json()
    assert created["success"] is True
    assert created["data"]["coverUrl"] == "/api/book/cover/proxy?url=https%3A%2F%2Fimg9.doubanio.com%2Fx.jpg"
    page = client.post("/api/book/page", params={"page": 1, "size": 24}).json()["data"]
    row = next(item for item in page["content"] if item["title"] == "旧封面书")
    assert row["coverUrl"].startswith("/api/book/cover/proxy")
    client.post("/api/book/progress/" + row["id"], json={"progress": 10})
    client.post("/api/book/reading/" + row["id"])
    summary = client.get("/api/dashboard/summary").json()["data"]
    recent = next(item for item in summary["books"]["recent"] if item["title"] == "旧封面书")
    assert recent["coverUrl"].startswith("/api/book/cover/proxy")
