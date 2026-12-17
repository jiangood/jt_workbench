from __future__ import annotations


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
