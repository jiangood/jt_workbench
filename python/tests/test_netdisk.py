from __future__ import annotations

import httpx
import pytest

from jt_workbench.services import baidu_pan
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


def _upload(client, folder: str, filename: str, data: bytes, overwrite: bool = False) -> dict:
    prepared = client.post(
        "/api/netdisk/upload/prepare",
        json={"dir": folder, "filename": filename, "size": len(data), "overwrite": overwrite},
    ).json()
    assert prepared["success"] is True, prepared
    info = prepared["data"]
    chunk_size = info["chunkSize"]
    for index in range(info["totalChunks"]):
        chunk = data[index * chunk_size:(index + 1) * chunk_size]
        resp = client.post(
            "/api/netdisk/upload/chunk",
            params={"uploadId": info["uploadId"], "index": index},
            content=chunk,
            headers={"Content-Type": "application/octet-stream"},
        ).json()
        assert resp["success"] is True, resp
    completed = client.post("/api/netdisk/upload/complete", json={"uploadId": info["uploadId"]}).json()
    assert completed["success"] is True, completed
    return completed["data"]


def test_netdisk_folder_upload_rename_download_delete(fake_baidu, tmp_path):
    app, client = _build_client(tmp_path)
    try:
        _set_token(client)
        # 根目录与子目录浏览
        root = client.get("/api/netdisk/list", params={"dir": ""}).json()
        assert root["success"] is True and root["data"] == []

        created = client.post("/api/netdisk/mkdir", json={"dir": "", "name": "文档"}).json()
        assert created["success"] is True, created
        assert created["data"]["path"] == "文档"
        assert "/apps/music-test-app/文档" in fake_baidu.dirs

        duplicate = client.post("/api/netdisk/mkdir", json={"dir": "", "name": "文档"}).json()
        assert duplicate["success"] is False and "同名" in duplicate["message"]

        sub = client.post("/api/netdisk/mkdir", json={"dir": "文档", "name": "子目录"}).json()
        assert sub["success"] is True, sub

        payload = b"hello-netdisk" * 1024
        uploaded = _upload(client, "文档/子目录", "笔记.txt", payload)
        assert uploaded["path"] == "文档/子目录/笔记.txt"
        assert uploaded["size"] == len(payload)
        assert fake_baidu.files["/apps/music-test-app/文档/子目录/笔记.txt"] == payload

        listing = client.get("/api/netdisk/list", params={"dir": "文档/子目录"}).json()["data"]
        assert [item["name"] for item in listing] == ["笔记.txt"]
        assert listing[0]["isDir"] is False and listing[0]["mtime"] > 0

        root_list = client.get("/api/netdisk/list", params={"dir": ""}).json()["data"]
        assert root_list[0]["name"] == "文档" and root_list[0]["isDir"] is True

        info = client.get("/api/netdisk/stat", params={"path": "文档/子目录/笔记.txt"}).json()["data"]
        assert info["name"] == "笔记.txt" and info["size"] == len(payload)
        assert client.get("/api/netdisk/stat", params={"path": ""}).json()["data"]["isDir"] is True
        assert client.get("/api/netdisk/stat", params={"path": "文档/不存在.txt"}).json()["data"] is None

        duplicate_upload = client.post(
            "/api/netdisk/upload/prepare",
            json={"dir": "文档/子目录", "filename": "笔记.txt", "size": 5},
        ).json()
        assert duplicate_upload["success"] is False and "同名" in duplicate_upload["message"]

        # 覆盖上传（挂载保存场景）
        updated = _upload(client, "文档/子目录", "笔记.txt", b"updated", overwrite=True)
        assert updated["size"] == 7
        assert fake_baidu.files["/apps/music-test-app/文档/子目录/笔记.txt"] == b"updated"

        downloaded = client.get("/api/netdisk/download", params={"path": "文档/子目录/笔记.txt"})
        assert downloaded.status_code == 200 and downloaded.content == b"updated"
        assert "attachment" in downloaded.headers["content-disposition"]
        ranged = client.get(
            "/api/netdisk/download",
            params={"path": "文档/子目录/笔记.txt"},
            headers={"Range": "bytes=1-3"},
        )
        assert ranged.status_code == 206 and ranged.content == b"pda"
        head = client.head("/api/netdisk/download", params={"path": "文档/子目录/笔记.txt"})
        assert head.status_code == 200 and head.headers["content-length"] == "7"

        renamed = client.post(
            "/api/netdisk/rename",
            json={"path": "文档/子目录/笔记.txt", "name": "改名.txt"},
        ).json()
        assert renamed["success"] is True, renamed
        assert renamed["data"]["path"] == "文档/子目录/改名.txt"
        assert "/apps/music-test-app/文档/子目录/笔记.txt" not in fake_baidu.files
        assert "/apps/music-test-app/文档/子目录/改名.txt" in fake_baidu.files

        renamed_dir = client.post(
            "/api/netdisk/rename",
            json={"path": "文档/子目录", "name": "新子目录"},
        ).json()
        assert renamed_dir["success"] is True, renamed_dir
        assert "/apps/music-test-app/文档/新子目录/改名.txt" in fake_baidu.files

        deleted = client.post("/api/netdisk/delete", json={"paths": ["文档/新子目录"]}).json()
        assert deleted["success"] is True and deleted["data"]["deleted"] == 1
        assert not any(path.startswith("/apps/music-test-app/文档/新子目录") for path in fake_baidu.files)

        # 非法路径与非法名称
        bad = client.get("/api/netdisk/list", params={"dir": "../x"}).json()
        assert bad["success"] is False
        bad_name = client.post("/api/netdisk/mkdir", json={"dir": "", "name": "a/b"}).json()
        assert bad_name["success"] is False
    finally:
        client.__exit__(None, None, None)


def test_netdisk_storage_generic_direct_upload_and_ticket(fake_baidu, tmp_path):
    app, client = _build_client(tmp_path)
    try:
        _set_token(client)
        client.post("/api/netdisk/mkdir", json={"dir": "", "name": "文档"})
        data = b"direct-netdisk-upload" * 50
        prepared = client.post(
            "/api/storage/baidu/upload/prepare",
            json={"area": "netdisk", "dir": "文档", "filename": "直连.txt", "size": len(data)},
        ).json()
        assert prepared["success"] is True, prepared
        info = prepared["data"]
        assert info["supported"] is True
        assert info["area"] == "netdisk"
        assert info["objectName"] == "baidu:文档/直连.txt"
        assert info["remotePath"] == "/apps/music-test-app/文档/直连.txt"
        assert info["accessToken"] == "access-1"

        fake_baidu.files[info["remotePath"]] = data
        completed = client.post(
            "/api/storage/baidu/upload/complete",
            json={"uploadId": info["uploadId"]},
        ).json()
        assert completed["success"] is True, completed
        assert completed["data"]["area"] == "netdisk"
        assert completed["data"]["item"]["path"] == "文档/直连.txt"
        assert completed["data"]["item"]["size"] == len(data)

        ticket_resp = client.post(
            "/api/storage/baidu/ticket",
            json={"area": "netdisk", "path": "文档/直连.txt"},
        ).json()
        assert ticket_resp["success"] is True, ticket_resp
        ticket = ticket_resp["data"]
        assert ticket["supported"] is True
        assert ticket["area"] == "netdisk"
        assert ticket["filename"] == "直连.txt"
        assert ticket["size"] == len(data)
        with httpx.Client(transport=httpx.MockTransport(fake_baidu.handler)) as dl:
            downloaded = dl.get(ticket["url"], headers=ticket["headers"])
            assert downloaded.status_code == 200
            assert downloaded.content == data
    finally:
        client.__exit__(None, None, None)
