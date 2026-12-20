from __future__ import annotations

import io
import json
import zipfile
from xml.etree import ElementTree

import httpx
import pytest

from open_admin.core.files import save_physical
from open_admin.models import uuid7
from jt_workbench.models import ZsxqComment, ZsxqEpubState, ZsxqFile, ZsxqGroup, ZsxqTopic
from jt_workbench.services import baidu_pan
from jt_workbench.services import zsxq as service
from jt_workbench.services import zsxq_epub
from test_music_baidu_storage import FakeBaidu, _build_client, _set_token


@pytest.fixture
def fake_baidu(monkeypatch, tmp_path):
    fake = FakeBaidu()
    monkeypatch.setenv("SYS_STORAGE_BACKEND", "BAIDU")
    monkeypatch.setenv("SYS_FILE_BAIDU_APP_KEY", "test-app-key")
    monkeypatch.setenv("SYS_FILE_BAIDU_SECRET_KEY", "test-secret-key")
    monkeypatch.setenv("SYS_FILE_BAIDU_APP_NAME", "music-test-app")
    monkeypatch.setenv("SYS_FILE_BAIDU_REDIRECT_URI", "https://jt.example.com/api/storage/baidu/oauth/callback")
    monkeypatch.setenv("SYS_FILE_BAIDU_CACHE_MAX_MB", "32")
    monkeypatch.setattr(baidu_pan, "_HTTP_TRANSPORT", httpx.MockTransport(fake.handler))
    baidu_pan._ensured_dirs.clear()
    yield fake
    monkeypatch.setattr(baidu_pan, "_HTTP_TRANSPORT", None)
    baidu_pan._ensured_dirs.clear()


def _seed(app):
    settings = app.state.settings
    save_physical(settings, "zsxq-img/demo.png", b"\x89PNG\r\n\x1a\nfake-image")
    with app.state.session_factory() as db:
        db.add(ZsxqGroup(id="g1", name="测试星球", owner_id="1001", owner="星主", enabled=True))
        db.add(
            ZsxqTopic(
                id=uuid7(),
                topic_id="10001",
                group_id="g1",
                author="成员",
                author_id="2002",
                digest="普通帖子内容\n详情参见 <e type=\"web\" href=\"https%3A%2F%2Fexample.com\" title=\"%E9%93%BE%E6%8E%A5\" />",
                visible=True,
                source_create_time="2026-12-01T10:00:00.000+0800",
                comment_count=2,
                images=json.dumps(["zsxq-img/demo.png"]),
            )
        )
        db.add(
            ZsxqTopic(
                id=uuid7(),
                topic_id="10002",
                group_id="g1",
                column_id="c1",
                author="星主",
                author_id="1001",
                article_title="专栏文章",
                article_content='<h2>小标题</h2><p>专栏正文<script>alert(1)</script></p><img src="https://images.zsxq.com/remote.jpg"/>',
                visible=True,
                source_create_time="2026-12-02T10:00:00.000+0800",
            )
        )
        db.add(
            ZsxqComment(
                id=uuid7(),
                topic_id="10001",
                comment_id="c-1",
                group_id="g1",
                author="星主",
                text="星主评论",
                source_create_time="2026-12-01T11:00:00.000+0800",
            )
        )
        db.add(
            ZsxqFile(
                id=uuid7(),
                topic_id="10001",
                group_id="g1",
                file_id="f1",
                name="报告.pdf",
                file_size=2048,
            )
        )
        db.commit()


def test_zsxq_epub_generates_to_netdisk_and_skips_unchanged(fake_baidu, tmp_path):
    app, client = _build_client(tmp_path)
    try:
        _set_token(client)
        _seed(app)
        settings = app.state.settings
        with app.state.session_factory() as db:
            result = zsxq_epub.regenerate_group_epub(settings, db, "g1")
            db.commit()
            assert result["generated"] is True, result
            assert result["path"] == "知识星球/测试星球.epub"
            state = db.get(ZsxqEpubState, "g1")
            assert state is not None and state.topic_count == 2 and state.file_size > 0

        remote = "/apps/music-test-app/知识星球/测试星球.epub"
        assert remote in fake_baidu.files
        payload = fake_baidu.files[remote]
        with zipfile.ZipFile(io.BytesIO(payload)) as zf:
            assert zf.read("mimetype") == b"application/epub+zip"
            container = zf.read("META-INF/container.xml").decode("utf-8")
            assert "OEBPS/content.opf" in container
            opf = zf.read("OEBPS/content.opf").decode("utf-8")
            assert "测试星球" in opf and "topic-0001" in opf and "topic-0002" in opf
            nav = zf.read("OEBPS/nav.xhtml").decode("utf-8")
            assert "普通帖子内容" in nav and "专栏文章" in nav
            chapter1 = zf.read("OEBPS/text/topic-0001.xhtml").decode("utf-8")
            assert "普通帖子内容" in chapter1
            assert "https://example.com" in chapter1 and "链接" in chapter1
            assert "星主评论" in chapter1 and "报告.pdf" in chapter1
            assert "../images/img-0001.png" in chapter1
            assert zf.read("OEBPS/images/img-0001.png") == b"\x89PNG\r\n\x1a\nfake-image"
            chapter2 = zf.read("OEBPS/text/topic-0002.xhtml").decode("utf-8")
            assert "专栏正文" in chapter2 and "alert(1)" not in chapter2
            assert "https://images.zsxq.com/remote.jpg" in chapter2
            for name in (
                "META-INF/container.xml",
                "OEBPS/content.opf",
                "OEBPS/nav.xhtml",
                "OEBPS/text/topic-0001.xhtml",
                "OEBPS/text/topic-0002.xhtml",
            ):
                ElementTree.fromstring(zf.read(name))

        # 列表接口可直接看到网盘「知识星球」目录和 EPUB 文件
        root = client.get("/api/netdisk/list", params={"dir": ""}).json()["data"]
        assert any(item["name"] == "知识星球" and item["isDir"] for item in root)
        listing = client.get("/api/netdisk/list", params={"dir": "知识星球"}).json()["data"]
        assert [item["name"] for item in listing] == ["测试星球.epub"]

        # 内容未变化且远端文件存在时跳过上传
        uploads_before = len(fake_baidu.uploads)
        with app.state.session_factory() as db:
            again = zsxq_epub.regenerate_group_epub(settings, db, "g1")
            db.commit()
            assert again["skipped"] is True and again["generated"] is False
        assert len(fake_baidu.uploads) == uploads_before

        # 新内容触发重新上传覆盖同名文件
        with app.state.session_factory() as db:
            db.add(
                ZsxqTopic(
                    id=uuid7(),
                    topic_id="10003",
                    group_id="g1",
                    author="成员",
                    digest="新增话题",
                    visible=True,
                    source_create_time="2026-12-03T10:00:00.000+0800",
                )
            )
            db.commit()
            updated = zsxq_epub.regenerate_group_epub(settings, db, "g1")
            db.commit()
            assert updated["generated"] is True and updated["topics"] == 3
        assert len(fake_baidu.uploads) > uploads_before
        with zipfile.ZipFile(io.BytesIO(fake_baidu.files[remote])) as zf:
            assert "新增话题" in zf.read("OEBPS/text/topic-0003.xhtml").decode("utf-8")

        # 星球改名后迁移到新文件名并删除旧文件
        with app.state.session_factory() as db:
            group = db.get(ZsxqGroup, "g1")
            group.name = "改名星球"
            db.commit()
            renamed = zsxq_epub.regenerate_group_epub(settings, db, "g1")
            db.commit()
            assert renamed["path"] == "知识星球/改名星球.epub"
        assert remote not in fake_baidu.files
        assert "/apps/music-test-app/知识星球/改名星球.epub" in fake_baidu.files

        # 清空/删除星球数据时同步移除网盘 EPUB
        with app.state.session_factory() as db:
            service.clear_scraped_data(db, settings, "g1")
            db.commit()
            assert db.get(ZsxqEpubState, "g1") is None
        assert "/apps/music-test-app/知识星球/改名星球.epub" not in fake_baidu.files
    finally:
        client.__exit__(None, None, None)
