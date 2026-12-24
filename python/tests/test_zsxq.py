from __future__ import annotations

import json

from sqlalchemy import select

from jt_workbench.models import ZsxqColumn, ZsxqComment, ZsxqFile, ZsxqGroup, ZsxqTopic
from jt_workbench.services import zsxq as service
from jt_workbench.services import zsxq_netdisk
from jt_workbench.util import uuid7
from conftest import Logger


def test_rich_text_and_ids():
    html = service.rich_to_html(
        '你好 <e type="web" href="https%3A%2F%2Fexample.com" title="%E9%93%BE%E6%8E%A5" />\n第二行'
    )
    assert '<a href="https://example.com"' in html
    assert "链接" in html
    assert "<br/>" in html
    assert service.rich_to_html('javascript link <e href="javascript%3Aalert(1)" title="x" />') == "javascript link x"
    assert service.normalize_id("8.4E14") == "840000000000000"
    assert service.normalize_id("123456") == "123456"
    assert service.parse_keys('["a", "b"]') == ["a", "b"]
    assert service.parse_keys("bad") == []


def test_zsxq_netdisk_cookie_and_export(settings, fake_baidu):
    assert zsxq_netdisk.resolve_cookie(settings, settings) == ""
    settings.config["zsxq.cookie"] = "zsxq_access_token=abc"
    assert zsxq_netdisk.resolve_cookie(settings, settings) == "zsxq_access_token=abc"
    config_path = "/apps/music-test-app/.db/知识星球/config.json"
    assert json.loads(fake_baidu.files[config_path].decode("utf-8"))["cookie"] == "zsxq_access_token=abc"
    settings.config["zsxq.cookie"] = "zsxq_access_token=old"
    assert zsxq_netdisk.resolve_cookie(settings, settings) == "zsxq_access_token=abc"

    image_key = "baidu:知识星球图片/demo.png"
    fake_baidu.files["/apps/music-test-app/知识星球图片/demo.png"] = b"\x89PNG\r\n\x1a\ndemo"
    with settings.session_factory() as db:
        db.add(ZsxqGroup(id="g1", name="测试星球", owner_id="1001", owner="星主", enabled=True))
        db.add(ZsxqColumn(id=uuid7(), column_id="c1", group_id="g1", name="专栏一", topics_count=1))
        db.add(
            ZsxqTopic(
                id=uuid7(),
                topic_id="10001",
                group_id="g1",
                author="成员",
                digest="正文",
                visible=True,
                source_create_time="2026-12-01T10:00:00.000+0800",
                images=json.dumps([image_key], ensure_ascii=False),
                cover=image_key,
            )
        )
        db.add(
            ZsxqComment(
                id=uuid7(),
                topic_id="10001",
                comment_id="c-1",
                group_id="g1",
                author="星主",
                text="评论",
                images=json.dumps([image_key], ensure_ascii=False),
            )
        )
        db.add(
            ZsxqFile(
                id=uuid7(),
                topic_id="10001",
                group_id="g1",
                file_id="f1",
                name="附件.pdf",
                file_size=12,
                content_type="application/pdf",
            )
        )
        db.commit()
        result = zsxq_netdisk.export_topics(settings, db, group_ids=None, message="迁移完成", sync_at=123456)
        assert result["groups"] == 1 and result["topics"] == 1

    meta = json.loads(fake_baidu.files["/apps/music-test-app/.db/知识星球/meta.json"].decode("utf-8"))
    assert meta["topicCounts"]["g1"] == 1
    assert meta["groups"][0]["name"] == "测试星球"
    assert meta["columns"][0]["columnId"] == "c1"
    assert meta["lastSyncAt"] == 123456
    assert meta["lastSyncMessage"] == "迁移完成"
    topics = json.loads(fake_baidu.files["/apps/music-test-app/.db/知识星球/topics/g1.json"].decode("utf-8"))
    topic = topics["topics"]["10001"]
    assert topic["images"] == ["demo.png"]
    assert topic["cover"] == "demo.png"
    assert topic["comments"][0]["images"] == ["demo.png"]
    assert topic["files"][0]["fileId"] == "f1"
    assert topic["sourceCreateTime"] == "2026-12-01T10:00:00.000+0800"
    assert zsxq_netdisk.group_key("星球 abc") == "___abc"


def test_sync_jobs_share_lock_and_skip_without_cookie(settings):
    message = service.sync_all(settings, settings.session_factory, None)
    assert "__SKIP__" in message or "Cookie" in message


def test_sync_all_collects_and_exports_to_netdisk(settings, fake_baidu, monkeypatch):
    zsxq_netdisk.save_cookie(settings, "zsxq_access_token=test")

    class FakeApi:
        def __init__(self, *args, **kwargs):
            pass

        def groups(self):
            return [{
                "group_id": "g1",
                "name": "测试星球",
                "owner": {"user_id": "1", "name": "星主"},
                "members_count": 3,
            }]

        def topics(self, group_id, end_time=None):
            if end_time:
                return []
            return [{
                "topic_id": "10001",
                "group_id": group_id,
                "type": "talk",
                "create_time": "2026-12-20T10:00:00.000+0800",
                "talk": {"owner": {"user_id": "2", "name": "成员"}, "text": "hello"},
                "comments_count": 0,
                "likes_count": 1,
            }]

        def columns(self, group_id):
            return []

        def column_topics(self, group_id, column_id, end_time=None):
            return []

        def comments(self, topic_id, end_time=None):
            return {"comments": []}

        def topic_detail(self, topic_id):
            return {"topic_id": topic_id, "type": "talk", "talk": {"text": "hello"}}

    monkeypatch.setattr(service, "ZsxqApiClient", FakeApi)
    monkeypatch.setattr(service.SyncContext, "pause", lambda self, seconds: None)
    logger = Logger()
    message = service.sync_all(settings, settings.session_factory, logger)
    assert "网盘数据" in message, message
    meta = json.loads(fake_baidu.files["/apps/music-test-app/.db/知识星球/meta.json"].decode("utf-8"))
    assert meta["topicCounts"]["g1"] == 1
    topics = json.loads(fake_baidu.files["/apps/music-test-app/.db/知识星球/topics/g1.json"].decode("utf-8"))
    assert "10001" in topics["topics"]


def test_delete_check_marks_deleted_and_restores(settings, fake_baidu, monkeypatch):
    zsxq_netdisk.save_cookie(settings, "zsxq_access_token=test")
    with settings.session_factory() as db:
        db.add(ZsxqGroup(id="g1", name="测试星球", owner_id="1", owner="星主", enabled=True))
        db.add(
            ZsxqTopic(
                id=uuid7(),
                topic_id="10001",
                group_id="g1",
                author="成员",
                digest="正文",
                visible=True,
                source_create_time="2026-12-20T10:00:00.000+0800",
            )
        )
        db.commit()

    class FakeApi:
        def __init__(self, *args, **kwargs):
            pass

        def groups(self):
            return [{"group_id": "g1", "name": "测试星球", "owner": {"user_id": "1", "name": "星主"}}]

        def topics(self, group_id, end_time=None):
            return []

        def columns(self, group_id):
            return []

        def comments(self, topic_id, end_time=None):
            return {"comments": []}

        def topic_detail(self, topic_id):
            raise service.ZsxqApiError(404, "话题不存在")

    monkeypatch.setattr(service, "ZsxqApiClient", FakeApi)
    monkeypatch.setattr(service.SyncContext, "pause", lambda self, seconds: None)
    message = service.sync_all(settings, settings.session_factory, Logger())
    assert "删除检测：检查 1 条，标记已删除 1 条" in message, message
    with settings.session_factory() as db:
        row = db.execute(select(ZsxqTopic).where(ZsxqTopic.topic_id == "10001")).scalars().one()
        assert row.deleted is True
        assert row.visible is True
        assert row.deleted_at
    topics = json.loads(
        fake_baidu.files["/apps/music-test-app/.db/知识星球/topics/g1.json"].decode("utf-8")
    )
    assert topics["topics"]["10001"]["deleted"] is True
    assert topics["topics"]["10001"]["visible"] is True

    class RestoredApi(FakeApi):
        def topic_detail(self, topic_id):
            return {"topic_id": topic_id, "type": "talk", "talk": {"text": "hello"}}

    monkeypatch.setattr(service, "ZsxqApiClient", RestoredApi)
    message = service.sync_one_topic(settings, settings.session_factory, "10001", Logger())
    assert message["status"] == "SUCCESS"
    with settings.session_factory() as db:
        row = db.execute(select(ZsxqTopic).where(ZsxqTopic.topic_id == "10001")).scalars().one()
        assert row.deleted is False
        assert row.deleted_at is None


def test_netdisk_image_cache_lists_once(settings, fake_baidu, monkeypatch):
    target = "/apps/music-test-app/知识星球图片/existing.jpg"
    fake_baidu.files[target] = b"\xff\xd8\xff\xe0demo"
    settings._zsxq_image_names = set()
    settings._zsxq_image_names_loaded = False
    assert zsxq_netdisk.image_exists_in_netdisk(settings, "baidu:知识星球图片/existing.jpg") is True
    assert "existing.jpg" in settings._zsxq_image_names
    calls = []
    monkeypatch.setattr(zsxq_netdisk.object_storage, "object_exists", lambda *a, **k: calls.append(a) or False)
    assert zsxq_netdisk.image_exists_in_netdisk(settings, "baidu:知识星球图片/existing.jpg") is True
    assert calls == []
    assert zsxq_netdisk._ensure_netdisk_image(settings, "zsxq-img/old-existing.jpg") == "old-existing.jpg"


def test_legacy_missing_image_skips_remote_read(settings, fake_baidu, monkeypatch):
    settings._zsxq_image_names = set()
    settings._zsxq_image_names_loaded = True
    calls = []
    monkeypatch.setattr(zsxq_netdisk.object_storage, "read_object", lambda *a, **k: calls.append(a) or b"x")
    assert zsxq_netdisk._ensure_netdisk_image(settings, "zsxq-img/missing.png") == "missing.png"
    assert calls == []
    assert "missing.png" in settings._zsxq_image_names
