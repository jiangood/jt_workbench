from __future__ import annotations

import json

import httpx
import pytest
from open_admin.models import uuid7

from jt_workbench.models import ZsxqColumn, ZsxqComment, ZsxqFile, ZsxqGroup, ZsxqTopic
from jt_workbench.services import baidu_pan
from jt_workbench.services import zsxq_netdisk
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


class _Config:
    def __init__(self, cookie):
        self.cookie = cookie

    def get_string(self, key):
        return self.cookie if key == "zsxq.cookie" else None


def test_zsxq_netdisk_cookie_and_export(fake_baidu, tmp_path):
    app, client = _build_client(tmp_path)
    try:
        settings = app.state.settings
        _set_token(client)
        assert zsxq_netdisk.resolve_cookie(settings, _Config("zsxq_access_token=abc")) == "zsxq_access_token=abc"
        config_path = "/apps/music-test-app/知识星球/.jt/config.json"
        assert json.loads(fake_baidu.files[config_path].decode("utf-8"))["cookie"] == "zsxq_access_token=abc"
        # 网盘 Cookie 优先于服务端配置
        assert zsxq_netdisk.resolve_cookie(settings, _Config("zsxq_access_token=old")) == "zsxq_access_token=abc"

        image_key = "baidu:知识星球图片/demo.png"
        fake_baidu.files["/apps/music-test-app/知识星球图片/demo.png"] = b"\x89PNG\r\n\x1a\ndemo"
        with app.state.session_factory() as db:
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

        meta = json.loads(fake_baidu.files["/apps/music-test-app/知识星球/.jt/meta.json"].decode("utf-8"))
        assert meta["topicCounts"]["g1"] == 1
        assert meta["groups"][0]["name"] == "测试星球"
        assert meta["columns"][0]["columnId"] == "c1"
        assert meta["lastSyncAt"] == 123456
        assert meta["lastSyncMessage"] == "迁移完成"
        topics = json.loads(fake_baidu.files["/apps/music-test-app/知识星球/.jt/topics/g1.json"].decode("utf-8"))
        topic = topics["topics"]["10001"]
        assert topic["images"] == ["demo.png"]
        assert topic["cover"] == "demo.png"
        assert topic["comments"][0]["images"] == ["demo.png"]
        assert topic["files"][0]["fileId"] == "f1"
        assert topic["sourceCreateTime"] == "2026-12-01T10:00:00.000+0800"
        assert zsxq_netdisk.group_key("星球 abc") == "___abc"
    finally:
        client.__exit__(None, None, None)
