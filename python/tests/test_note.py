from __future__ import annotations

import re
from datetime import date

from jt_workbench.services.note import default_note_title


def _find(rows, title):
    return next(row for row in rows if row["title"] == title)


def test_note_crud_and_folders(client):
    resp = client.post("/api/note/folders", json={"name": "工作", "seq": 1})
    assert resp.json()["success"] is True
    folder_id = resp.json()["data"]["id"]

    resp = client.post(
        "/api/note/create",
        json={
            "title": "测试笔记",
            "content": "# 标题\n\n**粗体** 和 [链接](https://example.com)",
            "folderId": folder_id,
            "attachments": "",
            "readState": 0,
            "encrypted": False,
        },
    )
    data = resp.json()["data"]
    note_id = data["id"]
    assert data["content"].startswith("# 标题")
    assert data["readState"] == 0

    page = client.post("/api/note/page", params={"page": 1, "size": 20, "folderId": folder_id})
    payload = page.json()["data"]
    assert payload["totalElements"] == 1
    item = payload["content"][0]
    assert item["title"] == "测试笔记"
    assert "粗体" in item["contentSummary"]
    assert item["folderId"] == folder_id
    assert item["encrypted"] is False

    info = client.get(f"/api/note/info/{note_id}").json()["data"]
    assert info["folderName"] == "工作"
    assert info["content"].startswith("# 标题")

    resp = client.post(
        "/api/note/update",
        json={
            "id": note_id,
            "title": "测试笔记2",
            "content": "更新后内容",
            "folderId": None,
            "attachments": "",
            "readState": 2,
            "encrypted": False,
        },
    )
    assert resp.json()["success"] is True
    info = client.get(f"/api/note/info/{note_id}").json()["data"]
    assert info["title"] == "测试笔记2"
    assert info["content"] == "更新后内容"
    assert info["folderId"] is None

    page = client.post("/api/note/page", params={"page": 1, "size": 20, "keyword": "测试笔记2"})
    assert page.json()["data"]["totalElements"] == 1

    resp = client.post("/api/note/delete", json={"id": note_id})
    assert resp.json()["success"] is True
    assert client.get(f"/api/note/info/{note_id}").json()["data"] is None


def test_note_star_and_trash_flow(client):
    note_id = client.post(
        "/api/note/create",
        json={"title": "回收站测试", "content": "正文", "encrypted": False},
    ).json()["data"]["id"]

    # 加星/取消加星
    r = client.post("/api/note/star", json={"id": note_id, "starred": True})
    assert r.json()["data"]["starred"] is True
    page = client.post("/api/note/page", params={"starred": "true"}).json()["data"]
    assert [row["id"] for row in page["content"]] == [note_id]
    assert page["content"][0]["starred"] is True

    r = client.post("/api/note/star", json={"id": note_id, "starred": False})
    assert r.json()["data"]["starred"] is False
    page = client.post("/api/note/page", params={"starred": "true"}).json()["data"]
    assert page["totalElements"] == 0

    # 删除进入回收站，默认列表不可见，回收站可见，且不能编辑
    client.post("/api/note/delete", json={"id": note_id})
    assert client.post("/api/note/page", params={"size": 50}).json()["data"]["totalElements"] == 0
    trash = client.post("/api/note/page", params={"trash": "true", "size": 50}).json()["data"]
    assert trash["totalElements"] == 1
    assert trash["content"][0]["id"] == note_id
    assert trash["content"][0]["deleted"] is True
    update_resp = client.post(
        "/api/note/update",
        json={"id": note_id, "title": "不应更新", "content": "x", "encrypted": False},
    )
    assert update_resp.json()["data"] is None

    # 恢复后回到正常列表
    restored = client.post("/api/note/restore", json={"id": note_id}).json()["data"]
    assert restored["id"] == note_id
    assert client.post("/api/note/page", params={"size": 50}).json()["data"]["totalElements"] == 1

    # 再次删除后彻底删除 / 清空回收站
    second_id = client.post(
        "/api/note/create",
        json={"title": "彻底删除测试", "content": "正文二", "encrypted": False},
    ).json()["data"]["id"]
    client.post("/api/note/delete", json={"id": note_id})
    assert client.post("/api/note/purge", json={"id": note_id}).json()["success"] is True
    client.post("/api/note/delete", json={"id": second_id})
    cleared = client.post("/api/note/trash/clear").json()["data"]
    assert cleared["count"] == 1
    trash = client.post("/api/note/page", params={"trash": "true", "size": 50}).json()["data"]
    assert trash["totalElements"] == 0


def test_note_folder_delete_uncategorizes(client):
    folder_id = client.post("/api/note/folders", json={"name": "待删目录"}).json()["data"]["id"]
    note_id = client.post(
        "/api/note/create",
        json={"title": "目录笔记", "content": "x", "folderId": folder_id, "encrypted": False},
    ).json()["data"]["id"]
    assert client.delete(f"/api/note/folders/{folder_id}").json()["success"] is True
    info = client.get(f"/api/note/info/{note_id}").json()["data"]
    assert info["folderId"] is None
    assert info["folderName"] is None


def test_encrypted_note_flow(client):
    resp = client.post(
        "/api/note/create",
        json={
            "title": "加密笔记",
            "content": "机密正文",
            "attachments": "",
            "encrypted": True,
            "password": "pass1234",
        },
    )
    data = resp.json()["data"]
    note_id = data["id"]
    assert data["encrypted"] is True
    assert data["content"] is None

    info = client.get(f"/api/note/info/{note_id}").json()["data"]
    assert info["encrypted"] is True
    assert info["content"] is None

    r = client.post("/api/note/unlock", json={"id": note_id, "password": "wrong"})
    assert r.json()["success"] is False

    unlocked = client.post("/api/note/unlock", json={"id": note_id, "password": "pass1234"}).json()["data"]
    assert unlocked["content"] == "机密正文"

    resp = client.post(
        "/api/note/update",
        json={
            "id": note_id,
            "title": "加密笔记",
            "content": "新的机密正文",
            "attachments": "",
            "encrypted": True,
            "password": "pass1234",
            "newPassword": "newpass5678",
        },
    )
    assert resp.json()["success"] is True
    assert client.post("/api/note/unlock", json={"id": note_id, "password": "pass1234"}).json()["success"] is False
    assert client.post("/api/note/unlock", json={"id": note_id, "password": "newpass5678"}).json()["data"]["content"] == "新的机密正文"

    resp = client.post(
        "/api/note/update",
        json={
            "id": note_id,
            "title": "已取消加密",
            "content": "明文正文",
            "attachments": "",
            "encrypted": False,
            "password": "newpass5678",
        },
    )
    assert resp.json()["success"] is True
    info = client.get(f"/api/note/info/{note_id}").json()["data"]
    assert info["encrypted"] is False
    assert info["content"] == "明文正文"


def test_note_default_title_format():
    assert default_note_title(date(2026, 12, 18)) == "2026年12月18日 星期五"
    assert default_note_title(date(2026, 12, 20)) == "2026年12月20日 星期日"
    assert default_note_title(date(2028, 2, 29)) == "2028年2月29日 星期二"


def test_note_blank_title_auto_generates_date_title(client):
    before = default_note_title()
    resp = client.post(
        "/api/note/create",
        json={"title": "   ", "content": "无标题正文", "encrypted": False},
    )
    data = resp.json()["data"]
    after = default_note_title()
    assert data["title"] in {before, after}
    assert data["title"] != "无标题笔记"
    assert re.fullmatch(r"\d{4}年\d{1,2}月\d{1,2}日 星期[一二三四五六日]", data["title"])

    cleared = client.post(
        "/api/note/update",
        json={"id": data["id"], "title": "", "content": "更新正文", "encrypted": False},
    ).json()["data"]
    assert cleared["title"] in {default_note_title(), before, after}
    assert cleared["title"] != "无标题笔记"
