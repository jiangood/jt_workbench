from __future__ import annotations


def test_music_upload_crud_download_and_delete(client):
    audio = b"ID3\x04\x00\x00\x00\x00\x00\x00fake-mp3-content"
    resp = client.post(
        "/api/music/upload",
        files={"file": ("周杰伦 - 稻香.mp3", audio, "audio/mpeg")},
    )
    body = resp.json()
    assert body["success"] is True, body
    music = body["data"]
    music_id = music["id"]
    assert music["title"] == "稻香"
    assert music["artist"] == "周杰伦"
    assert music["format"] == "mp3"
    assert music["size"] == len(audio)
    assert music["version"]
    assert music["r2Key"].startswith("music/")

    stats = client.get("/api/music/stats").json()["data"]
    assert stats["total"] == 1 and stats["size"] == len(audio)

    page = client.post(
        "/api/music/page",
        params={"page": 1, "size": 20},
        json={"keyword": "周杰伦"},
    ).json()["data"]
    assert page["totalElements"] == 1
    assert page["content"][0]["title"] == "稻香"
    assert client.post("/api/music/page", params={"page": 1, "size": 20}, json={"keyword": "不存在"}).json()["data"]["totalElements"] == 0

    inline = client.get(f"/api/music/file/{music_id}")
    assert inline.status_code == 200 and inline.content == audio
    assert inline.headers["x-music-version"] == music["version"]
    assert inline.headers["etag"] == f'"{music["version"]}"'
    assert inline.headers["content-type"].startswith("audio/mpeg")

    downloaded = client.get(f"/api/music/download/{music_id}")
    assert downloaded.status_code == 200 and downloaded.content == audio
    assert "attachment" in downloaded.headers["content-disposition"]
    assert downloaded.headers["x-music-version"] == music["version"]

    updated = client.post(
        "/api/music/update",
        json={"id": music_id, "title": "稻香 (Live)", "artist": "周杰伦", "album": "魔杰座", "duration": 223},
    ).json()
    assert updated["success"] is True
    detail = client.get(f"/api/music/info/{music_id}").json()["data"]
    assert detail["title"] == "稻香 (Live)"
    assert detail["album"] == "魔杰座"
    assert detail["duration"] == 223

    replaced = client.post(
        "/api/music/upload",
        data={"id": music_id},
        files={"file": ("live.flac", b"fLaC-new-content", "audio/flac")},
    ).json()
    assert replaced["success"] is True, replaced
    new_detail = replaced["data"]
    assert new_detail["format"] == "flac"
    assert new_detail["version"] != music["version"]
    assert client.get(f"/api/music/file/{music_id}").content == b"fLaC-new-content"
    assert client.get("/api/music/file/missing").status_code == 404

    assert client.post("/api/music/delete", json={"id": music_id}).json()["success"] is True
    assert client.get(f"/api/music/info/{music_id}").json()["data"] is None
    assert client.get(f"/api/music/file/{music_id}").status_code == 404


def test_music_import_from_sys_file_upload(client):
    uploaded = client.post(
        "/api/sys-file/upload",
        data={"isPublic": "false"},
        files={"file": ("陈奕迅 - 十年.mp3", b"mp3-bytes", "audio/mpeg")},
    ).json()
    assert uploaded["success"] is True, uploaded
    object_name = uploaded["data"]["objectName"]

    imported = client.post(
        "/api/music/import",
        json={"objectName": object_name, "title": "十年", "artist": "陈奕迅", "album": "黑白灰", "duration": 205},
    ).json()
    assert imported["success"] is True, imported
    music = imported["data"]
    assert music["title"] == "十年"
    assert music["album"] == "黑白灰"
    assert music["r2Key"] == object_name
    assert music["format"] == "mp3"
    assert client.get(f"/api/music/file/{music['id']}").content == b"mp3-bytes"

    assert client.post("/api/music/delete", json={"id": music["id"]}).json()["success"] is True
    # 删除音乐时同时清理框架临时/使用中的 SysFile 记录与对象
    assert client.get(f"/api/sys-file/download/{object_name}").status_code == 404


def test_music_upload_rejects_non_audio(client):
    resp = client.post(
        "/api/music/upload",
        files={"file": ("note.txt", b"hello", "text/plain")},
    )
    assert resp.json()["success"] is False
    assert resp.json()["message"]
