from __future__ import annotations

import json
from open_admin.core.files import save_physical
from open_admin.models import SysFile, uuid7
from sqlalchemy import select

from jt_workbench.models import Note, NoteFolder, NoteState
from jt_workbench.services import baidu_pan
from jt_workbench.services import note_migration, note_netdisk
from test_music_baidu_storage import FakeBaidu, _build_client, _set_token

import httpx
import pytest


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


def test_note_uploads_use_baidu_storage(client, fake_baidu, app, tmp_path):
    _set_token(client)
    image = client.post(
        "/api/note/upload-image",
        files={"file": ("示意图.png", b"\x89PNG\r\n\x1a\nnote-image", "image/png")},
    ).json()
    assert image["success"] is True, image
    image_name = image["data"]["objectName"]
    assert image_name.startswith("note/img/")

    attachment = client.post(
        "/api/note/upload",
        files={"file": ("报告.pdf", b"%PDF-1.7 note", "application/pdf")},
    ).json()
    assert attachment["success"] is True, attachment
    attachment_name = attachment["data"]["objectName"]
    assert attachment_name.startswith("note/file/")

    remote_images = [key for key in fake_baidu.files if key.startswith("/apps/music-test-app/笔记图片/")]
    remote_files = [key for key in fake_baidu.files if key.startswith("/apps/music-test-app/笔记附件/")]
    assert len(remote_images) == 1
    assert len(remote_files) == 1

    note = client.post(
        "/api/note/create",
        json={
            "title": "百度存储笔记",
            "content": f"![示意图](/api/note/file/{image_name})",
            "attachments": attachment_name,
            "encrypted": False,
        },
    ).json()["data"]
    with app.state.session_factory() as db:
        rows = db.execute(select(SysFile)).scalars().all()
        assert {row.object_name for row in rows} == {image_name, attachment_name}
        assert all(str(row.extra3).startswith("baidu:") for row in rows)
        assert {row.join_table for row in rows} == {"note"}

    inline = client.get(f"/api/note/file/{image_name}")
    assert inline.status_code == 200
    assert inline.content == b"\x89PNG\r\n\x1a\nnote-image"
    assert "inline" in inline.headers["content-disposition"]

    downloaded = client.get(f"/api/note/download/{attachment_name}")
    assert downloaded.status_code == 200
    assert downloaded.content == b"%PDF-1.7 note"
    assert "attachment" in downloaded.headers["content-disposition"]

    # 彻底删除时同步删除百度网盘对象与 SysFile 记录，不依赖框架 S3 清理
    client.post("/api/note/delete", json={"id": note["id"]})
    assert client.post("/api/note/purge", json={"id": note["id"]}).json()["success"] is True
    assert fake_baidu.files == {}
    with app.state.session_factory() as db:
        assert db.execute(select(SysFile)).scalars().all() == []


def test_migrate_legacy_note_files_to_baidu(fake_baidu, tmp_path):
    app, client = _build_client(tmp_path)
    try:
        settings = app.state.settings
        _set_token(client)
        # 模拟旧存储（本地/S3 兼容层）中已有的笔记图片与附件
        old_image_key = "public/img/202612/legacy-image.png"
        old_file_key = "private/202612/legacy-file.pdf"
        save_physical(settings, old_image_key, b"\x89PNG\r\n\x1a\nlegacy-image")
        save_physical(settings, old_file_key, b"%PDF-1.7 legacy")
        with app.state.session_factory() as db:
            image_row = SysFile(
                id=uuid7(),
                origin_name="旧图.png",
                object_name=old_image_key,
                suffix="png",
                size=len(b"\x89PNG\r\n\x1a\nlegacy-image"),
                mime_type="image/png",
                type="image",
                status="IN_USE",
                join_table="note",
                join_id="legacy-note",
            )
            file_row = SysFile(
                id=uuid7(),
                origin_name="旧附件.pdf",
                object_name=old_file_key,
                suffix="pdf",
                size=len(b"%PDF-1.7 legacy"),
                mime_type="application/pdf",
                status="IN_USE",
                join_table="note",
                join_id="legacy-note",
            )
            db.add(image_row)
            db.add(file_row)
            db.add(
                Note(
                    id="legacy-note",
                    title="旧笔记",
                    content=f"![旧图](/file/{old_image_key})",
                    attachments=old_file_key,
                    encrypted=False,
                )
            )
            db.commit()

        with app.state.session_factory() as db:
            summary = note_migration.migrate_legacy_note_files(settings, db, _Logger())
            assert "成功 2" in summary
            rows = db.execute(select(SysFile)).scalars().all()
            by_name = {row.object_name: row for row in rows}
            image_key = by_name[old_image_key].extra3
            file_key = by_name[old_file_key].extra3
            # 逻辑 object_name 不变，旧正文链接/附件列表无需改写
            assert old_image_key in {row.object_name for row in rows}
            assert old_file_key in {row.object_name for row in rows}
            assert image_key.startswith("baidu:笔记图片/")
            assert file_key.startswith("baidu:笔记附件/")
            assert fake_baidu.files[f"/apps/music-test-app/{image_key[len('baidu:'):]}"] == b"\x89PNG\r\n\x1a\nlegacy-image"
            assert fake_baidu.files[f"/apps/music-test-app/{file_key[len('baidu:'):]}"] == b"%PDF-1.7 legacy"

        # 删除旧存储文件后，笔记图片/附件仍可从百度网盘读取
        from open_admin.core.files import delete_physical

        delete_physical(settings, old_image_key)
        delete_physical(settings, old_file_key)
        image = client.get(f"/api/note/file/{old_image_key}")
        assert image.status_code == 200
        assert image.content == b"\x89PNG\r\n\x1a\nlegacy-image"
        downloaded = client.get(f"/api/note/download/{old_file_key}")
        assert downloaded.status_code == 200
        assert downloaded.content == b"%PDF-1.7 legacy"

        # 重复迁移为幂等
        with app.state.session_factory() as db:
            again = note_migration.migrate_legacy_note_files(settings, db, _Logger())
            assert "没有需要迁移" in again
    finally:
        client.__exit__(None, None, None)


def test_note_netdisk_export_markdown_index_and_password(fake_baidu, tmp_path):
    app, client = _build_client(tmp_path)
    try:
        _set_token(client)
        folder = client.post("/api/note/folders", json={"name": "工作"}).json()["data"]
        note = client.post(
            "/api/note/create",
            json={
                "title": "网盘笔记",
                "content": "# 正文\n内容",
                "folderId": folder["id"],
                "encrypted": False,
            },
        ).json()["data"]
        expected_path = f"/apps/music-test-app/笔记/工作/网盘笔记-{note['id'][:8]}.md"
        assert expected_path in fake_baidu.files
        raw = fake_baidu.files[expected_path].decode("utf-8")
        assert raw.startswith("<!-- jt-note-meta: ")
        assert "# 正文\n内容" in raw
        index_path = "/apps/music-test-app/笔记/.jt/index.json"
        index = json.loads(fake_baidu.files[index_path])
        meta = index["notes"][note["id"]]
        assert meta["title"] == "网盘笔记"
        assert meta["file"] == f"baidu:笔记/工作/网盘笔记-{note['id'][:8]}.md"
        assert [f["name"] for f in index["folders"]] == ["工作"]

        client.post(
            "/api/note/update",
            json={
                "id": note["id"],
                "title": "改名笔记",
                "content": "新内容",
                "folderId": folder["id"],
                "attachments": "",
                "encrypted": False,
            },
        )
        new_path = f"/apps/music-test-app/笔记/工作/改名笔记-{note['id'][:8]}.md"
        assert new_path in fake_baidu.files and expected_path not in fake_baidu.files
        client.post("/api/note/star", json={"id": note["id"], "starred": True})
        index = json.loads(fake_baidu.files[index_path])
        assert index["notes"][note["id"]]["starred"] is True

        with app.state.session_factory() as db:
            from open_admin.core.config_specs import ConfigService

            ConfigService(db, app.state.settings).update({"note.encrypt-password": "secret-pass"})
            db.commit()
        note2 = client.post(
            "/api/note/create",
            json={"title": "加密导出", "content": "机密内容", "encrypted": False},
        ).json()["data"]
        encrypted_path = f"/apps/music-test-app/笔记/加密导出-{note2['id'][:8]}.md"
        encrypted_raw = fake_baidu.files[encrypted_path].decode("utf-8")
        assert encrypted_raw.startswith("v1:")
        from jt_workbench.services.note_crypto import decrypt

        outer = json.loads(decrypt(encrypted_raw, "secret-pass"))
        assert outer["content"] == "机密内容"
        assert outer["meta"]["id"] == note2["id"]

        client.post("/api/note/delete", json={"id": note["id"]})
        client.post("/api/note/purge", json={"id": note["id"]})
        client.post("/api/note/delete", json={"id": note2["id"]})
        client.post("/api/note/purge", json={"id": note2["id"]})
        client.delete(f"/api/note/folders/{folder['id']}")
        assert not any(path.startswith("/apps/music-test-app/笔记/") for path in fake_baidu.files)
    finally:
        client.__exit__(None, None, None)


def test_note_netdisk_import_restores_db_cache(fake_baidu, tmp_path):
    app, client = _build_client(tmp_path)
    try:
        _set_token(client)
        folder = client.post("/api/note/folders", json={"name": "资料"}).json()["data"]
        note = client.post(
            "/api/note/create",
            json={
                "title": "可恢复笔记",
                "content": "网盘里的正文",
                "folderId": folder["id"],
                "encrypted": False,
            },
        ).json()["data"]
        client.post("/api/note/star", json={"id": note["id"], "starred": True})

        # 模拟本地缓存丢失（迁移/新库），网盘文件 + 索引仍在
        with app.state.session_factory() as db:
            for row in db.execute(select(NoteState)).scalars().all():
                db.delete(row)
            for row in db.execute(select(Note)).scalars().all():
                db.delete(row)
            for row in db.execute(select(NoteFolder)).scalars().all():
                db.delete(row)
            db.commit()
        assert client.get(f"/api/note/info/{note['id']}").json()["data"] is None

        with app.state.session_factory() as db:
            result = note_netdisk.import_all(app.state.settings, db)
            db.commit()
        assert result["notes"] == 1
        assert result["folders"] == 1
        info = client.get(f"/api/note/info/{note['id']}").json()["data"]
        assert info["title"] == "可恢复笔记"
        assert info["content"] == "网盘里的正文"
        assert info["folderId"] == folder["id"]
        assert info["folderName"] == "资料"
        assert info["starred"] is True
    finally:
        client.__exit__(None, None, None)


def test_note_refresh_from_netdisk_when_index_changes(fake_baidu, tmp_path):
    import base64

    app, client = _build_client(tmp_path)
    try:
        _set_token(client)
        note = client.post(
            "/api/note/create",
            json={"title": "原笔记", "content": "旧正文", "encrypted": False},
        ).json()["data"]
        note_id = note["id"]
        index_path = "/apps/music-test-app/笔记/.jt/index.json"
        old_file = f"/apps/music-test-app/笔记/原笔记-{note_id[:8]}.md"
        assert old_file in fake_baidu.files

        index = json.loads(fake_baidu.files[index_path])
        new_meta = dict(index["notes"][note_id])
        new_meta["title"] = "新标题"
        new_meta["updateTime"] = "2099-01-01T00:00:00"
        new_file_key = f"baidu:笔记/新标题-{note_id[:8]}.md"
        new_meta["file"] = new_file_key
        index["notes"][note_id] = new_meta
        fake_baidu.files[index_path] = (json.dumps(index, ensure_ascii=False) + " ").encode("utf-8")
        header = base64.b64encode(
            json.dumps(new_meta, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        ).decode("ascii")
        fake_baidu.files[f"/apps/music-test-app/笔记/新标题-{note_id[:8]}.md"] = (
            f"<!-- jt-note-meta: {header} -->\n新正文"
        ).encode("utf-8")
        fake_baidu.files.pop(old_file, None)

        info = client.get(f"/api/note/info/{note_id}").json()["data"]
        assert info["title"] == "新标题"
        assert info["content"] == "新正文"
    finally:
        client.__exit__(None, None, None)
