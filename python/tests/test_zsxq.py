from __future__ import annotations

import json

from jt_workbench.models import ZsxqColumn, ZsxqComment, ZsxqFile, ZsxqGroup, ZsxqTopic
from jt_workbench.services import zsxq_netdisk
from jt_workbench.util import uuid7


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
