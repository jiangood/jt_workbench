from __future__ import annotations

import json

import httpx
import pytest
from open_admin.core.files import delete_physical, save_physical
from open_admin.models import uuid7
from sqlalchemy import select

from jt_workbench.models import ZsxqComment, ZsxqFile, ZsxqGroup, ZsxqTopic
from jt_workbench.services import baidu_pan
from jt_workbench.services import zsxq as zsxq_service
from jt_workbench.services import zsxq_migration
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


class _Logger:
    def __init__(self):
        self.lines = []

    def info(self, message):
        self.lines.append(message)

    def warn(self, message):
        self.lines.append(message)

    warning = warn

    def error(self, message):
        self.lines.append(message)


def test_store_image_uses_baidu_prefix(fake_baidu, tmp_path, monkeypatch):
    app, client = _build_client(tmp_path)
    try:
        settings = app.state.settings
        _set_token(client)

        class _Response:
            status_code = 200
            content = b"\x89PNG\r\n\x1a\nzsxq-image"

        class _Client:
            def __init__(self, *args, **kwargs):
                pass

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def get(self, *args, **kwargs):
                return _Response()

        import types

        proxy = types.SimpleNamespace(Client=_Client, Timeout=httpx.Timeout)
        monkeypatch.setattr(zsxq_service, "httpx", proxy)
        key = zsxq_service.store_image(settings, "https://images.zsxq.com/demo.png")
        assert key is not None and key.startswith("baidu:知识星球图片/")
        remote = "/apps/music-test-app/" + key[len("baidu:"):]
        assert fake_baidu.files[remote] == b"\x89PNG\r\n\x1a\nzsxq-image"
        assert client.get("/api/zsxq/image", params={"key": key}).content == b"\x89PNG\r\n\x1a\nzsxq-image"
    finally:
        client.__exit__(None, None, None)


def test_migrate_zsxq_storage_to_baidu(fake_baidu, tmp_path):
    app, client = _build_client(tmp_path)
    try:
        settings = app.state.settings
        _set_token(client)
        image_a = "zsxq-img/" + "a" * 40 + ".png"
        image_b = "zsxq-img/" + "b" * 40 + ".jpg"
        file_key = "zsxq-file/f1_报告.pdf"
        save_physical(settings, image_a, b"\x89PNG\r\n\x1a\nimage-a")
        save_physical(settings, image_b, b"\xff\xd8\xffimage-b")
        save_physical(settings, file_key, b"%PDF-1.7 zsxq-file")
        with app.state.session_factory() as db:
            db.add(ZsxqGroup(id="g1", name="测试星球", owner_id="1001", owner="星主", enabled=True))
            db.add(
                ZsxqTopic(
                    id=uuid7(),
                    topic_id="10001",
                    group_id="g1",
                    author="成员",
                    digest="图片话题",
                    visible=True,
                    images=json.dumps([image_a, image_b], ensure_ascii=False),
                    cover=image_a,
                )
            )
            db.add(
                ZsxqComment(
                    id=uuid7(),
                    topic_id="10001",
                    comment_id="c-1",
                    group_id="g1",
                    author="星主",
                    text="评论图片",
                    images=json.dumps([image_b], ensure_ascii=False),
                )
            )
            db.add(
                ZsxqFile(
                    id=uuid7(),
                    topic_id="10001",
                    group_id="g1",
                    file_id="f1",
                    name="报告.pdf",
                    file_size=len(b"%PDF-1.7 zsxq-file"),
                    content_type="application/pdf",
                    s3_key=file_key,
                )
            )
            db.commit()

        with app.state.session_factory() as db:
            summary = zsxq_migration.migrate_legacy_zsxq_storage(
                settings, db, _Logger(), delete_source=True
            )
            assert "附件成功 1" in summary and "图片成功 2" in summary
            topic = db.execute(select(ZsxqTopic).where(ZsxqTopic.topic_id == "10001")).scalars().one()
            comment = db.execute(select(ZsxqComment).where(ZsxqComment.comment_id == "c-1")).scalars().one()
            file_row = db.execute(select(ZsxqFile).where(ZsxqFile.file_id == "f1")).scalars().one()
            new_images = zsxq_service.parse_keys(topic.images)
            assert all(key.startswith("baidu:知识星球图片/") for key in new_images)
            assert topic.cover == new_images[0]
            comment_images = zsxq_service.parse_keys(comment.images)
            assert comment_images == [new_images[1]]
            assert file_row.s3_key is not None and file_row.s3_key.startswith("baidu:知识星球附件/")
            new_file_key = file_row.s3_key
            assert fake_baidu.files["/apps/music-test-app/" + new_images[0][len("baidu:"):]] == b"\x89PNG\r\n\x1a\nimage-a"
            assert fake_baidu.files["/apps/music-test-app/" + new_images[1][len("baidu:"):]] == b"\xff\xd8\xffimage-b"
            assert fake_baidu.files["/apps/music-test-app/" + new_file_key[len("baidu:"):]] == b"%PDF-1.7 zsxq-file"

        # delete_source=True 后旧存储对象已删除，接口仍可从百度网盘读取
        delete_physical(settings, image_a)
        delete_physical(settings, image_b)
        delete_physical(settings, file_key)
        assert client.get("/api/zsxq/image", params={"key": new_images[0]}).content == b"\x89PNG\r\n\x1a\nimage-a"
        downloaded = client.get("/api/zsxq/file", params={"topicId": "10001", "fileId": "f1"})
        assert downloaded.status_code == 200
        assert downloaded.content == b"%PDF-1.7 zsxq-file"

        with app.state.session_factory() as db:
            again = zsxq_migration.migrate_legacy_zsxq_storage(settings, db, _Logger())
            assert "没有需要迁移" in again
    finally:
        client.__exit__(None, None, None)
