from __future__ import annotations

import json

import httpx
import pytest
from open_admin.core.files import save_physical
from open_admin.models import uuid7
from sqlalchemy import select

from jt_workbench.models import ZsxqComment, ZsxqFile, ZsxqGroup, ZsxqTopic
from jt_workbench.services import baidu_pan
from jt_workbench.services import zsxq as zsxq_service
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


def test_client_migration_next_download_range_and_complete(fake_baidu, tmp_path):
    app, client = _build_client(tmp_path)
    try:
        settings = app.state.settings
        _set_token(client)
        image_key = "zsxq-img/" + "c" * 40 + ".png"
        image_data = b"\x89PNG\r\n\x1a\nmigration-image"
        file_key = "zsxq-file/f1_migration.pdf"
        file_data = b"%PDF-1.7 migration-file"
        save_physical(settings, image_key, image_data)
        save_physical(settings, file_key, file_data)
        with app.state.session_factory() as db:
            db.add(ZsxqGroup(id="g1", name="测试星球", owner_id="1001", owner="星主", enabled=True))
            db.add(
                ZsxqTopic(
                    id=uuid7(),
                    topic_id="10001",
                    group_id="g1",
                    author="成员",
                    digest="迁移测试",
                    visible=True,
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
                    name="migration.pdf",
                    file_size=len(file_data),
                    s3_key=file_key,
                )
            )
            db.commit()

        next_resp = client.post("/api/storage/migration/next", json={"limit": 10}).json()
        assert next_resp["success"] is True, next_resp
        tasks = next_resp["data"]["tasks"]
        assert next_resp["data"]["totalTasks"] == 2
        assert next_resp["data"]["totalBytes"] == len(file_data)
        assert {task["kind"] for task in tasks} == {"zsxq-file", "zsxq-image"}
        image_task = next(task for task in tasks if task["kind"] == "zsxq-image")
        file_task = next(task for task in tasks if task["kind"] == "zsxq-file")
        assert image_task["targetKey"].startswith("baidu:知识星球图片/")
        assert file_task["targetKey"].startswith("baidu:知识星球附件/")
        assert image_task["remotePath"].startswith("/apps/music-test-app/知识星球图片/")
        assert image_task["downloadUrl"].startswith("/api/storage/migration/download?key=")
        assert image_task["skipUpload"] is False

        # 旧文件服务器下载接口支持 Range，便于客户端断点续传
        partial = client.get("/api/storage/migration/download", params={"key": image_key}, headers={"Range": "bytes=0-7"})
        assert partial.status_code == 206
        assert partial.content == image_data[:8]
        assert partial.headers["content-range"] == f"bytes 0-7/{len(image_data)}"
        full = client.get("/api/storage/migration/download", params={"key": image_key})
        assert full.status_code == 200 and full.content == image_data
        bad_range = client.get("/api/storage/migration/download", params={"key": image_key}, headers={"Range": "bytes=999-"})
        assert bad_range.status_code == 416

        # 模拟 Android 客户端直传百度成功（只写到目标工具函数对应位置）
        for task, data in ((image_task, image_data), (file_task, file_data)):
            remote = task["remotePath"].lstrip("/")
            fake_baidu.files["/" + remote] = data
        for task, size in ((image_task, None), (file_task, len(file_data))):
            completed = client.post(
                "/api/storage/migration/complete",
                json={
                    "kind": task["kind"],
                    "oldKey": task["oldKey"],
                    "targetKey": task["targetKey"],
                    **({"size": size} if size is not None else {}),
                },
            ).json()
            assert completed["success"] is True, completed

        with app.state.session_factory() as db:
            topic = db.execute(select(ZsxqTopic).where(ZsxqTopic.topic_id == "10001")).scalars().one()
            comment = db.execute(select(ZsxqComment).where(ZsxqComment.comment_id == "c-1")).scalars().one()
            file_row = db.execute(select(ZsxqFile).where(ZsxqFile.file_id == "f1")).scalars().one()
            assert zsxq_service.parse_keys(topic.images) == [image_task["targetKey"]]
            assert topic.cover == image_task["targetKey"]
            assert zsxq_service.parse_keys(comment.images) == [image_task["targetKey"]]
            assert file_row.s3_key == file_task["targetKey"]

        # 已完成的任务不会再返回
        after = client.post("/api/storage/migration/next", json={"limit": 10}).json()["data"]
        assert after["tasks"] == [] and after["done"] is True
    finally:
        client.__exit__(None, None, None)
