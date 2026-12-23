from __future__ import annotations

import hashlib
import json
import re
from urllib.parse import parse_qs, urlencode

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select

from open_admin import Settings
from open_admin.core.utils import encode_web_password
from open_admin.models import SysFile
from jt_workbench.main import build_app
from jt_workbench.services import baidu_pan, music_online


class FakeBaidu:
    def __init__(self):
        self.files: dict[str, bytes] = {}
        self.dirs: set[str] = set()
        self.uploads: dict[str, dict] = {}
        self.download_requests: list[httpx.Request] = []
        self.refresh_calls = 0
        self.refresh_tokens = {"refresh-1"}
        self.token_seq = 1
        self._upload_seq = 0

    def handler(self, request: httpx.Request) -> httpx.Response:
        url = request.url
        path = url.path
        if path == "/xpan/oauth/refreshtoken":
            body = json.loads(request.content.decode("utf-8"))
            return self._refresh(body.get("refresh_token"))
        if path == "/oauth/2.0/token" and url.params.get("grant_type") == "authorization_code":
            if url.params.get("code") != "good-code":
                return httpx.Response(400, json={"error": "invalid_grant", "error_description": "bad code"})
            return httpx.Response(
                200,
                json={
                    "access_token": "access-oauth",
                    "refresh_token": "refresh-oauth",
                    "expires_in": 2592000,
                    "scope": "basic netdisk",
                },
            )
        if path == "/oauth/2.0/token" and url.params.get("grant_type") == "refresh_token":
            return self._refresh(url.params.get("refresh_token"))
        if path == "/rest/2.0/xpan/file":
            method = url.params.get("method")
            if method == "create":
                return self._create(self._form(request))
            if method == "precreate":
                return self._precreate(self._form(request))
            if method == "filemetas":
                return self._filemetas(self._form(request))
            if method == "filemanager":
                return self._filemanager(self._form(request), url.params.get("opera"))
            if method == "list":
                remote_dir = (url.params.get("dir") or "").rstrip("/") + "/"
                items = []
                seen_dirs: set[str] = set()
                for path in self.dirs:
                    if not path.startswith(remote_dir):
                        continue
                    rest = path[len(remote_dir):]
                    if not rest or "/" in rest:
                        continue
                    seen_dirs.add(rest)
                    items.append({
                        "isdir": 1,
                        "path": path,
                        "server_filename": rest,
                        "server_mtime": 1700000000,
                        "server_ctime": 1700000000,
                    })
                for path in self.files:
                    if not path.startswith(remote_dir):
                        continue
                    rest = path[len(remote_dir):]
                    if "/" in rest:
                        first = rest.split("/", 1)[0]
                        if first not in seen_dirs:
                            seen_dirs.add(first)
                            items.append({
                                "isdir": 1,
                                "path": remote_dir + first,
                                "server_filename": first,
                                "server_mtime": 1700000000,
                                "server_ctime": 1700000000,
                            })
                    else:
                        items.append({
                            "isdir": 0,
                            "path": path,
                            "server_filename": rest,
                            "size": len(self.files[path]),
                            "server_mtime": 1700000000,
                            "server_ctime": 1700000000,
                        })
                return httpx.Response(200, json={"errno": 0, "list": items})
        if path == "/rest/2.0/pcs/file" and url.params.get("method") == "locateupload":
            return httpx.Response(200, json={"error_code": 0, "servers": [{"server": "https://upload.test"}]})
        if path == "/rest/2.0/pcs/superfile2":
            return self._superfile2(request, url.params)
        if path == "/download":
            return self._download(request)
        return httpx.Response(404, json={"errno": -1})

    def _refresh(self, refresh_token: str | None) -> httpx.Response:
        self.refresh_calls += 1
        if refresh_token not in self.refresh_tokens:
            return httpx.Response(400, json={"error": "invalid_grant"})
        self.refresh_tokens.remove(refresh_token)
        self.token_seq += 1
        new_refresh = f"refresh-{self.token_seq}"
        self.refresh_tokens.add(new_refresh)
        return httpx.Response(
            200,
            json={
                "access_token": f"access-{self.token_seq}",
                "refresh_token": new_refresh,
                "expires_in": 2592000,
                "scope": "basic netdisk",
            },
        )

    @staticmethod
    def _form(request: httpx.Request) -> dict[str, str]:
        if "application/x-www-form-urlencoded" not in request.headers.get("content-type", ""):
            return {}
        parsed = parse_qs(request.content.decode("utf-8"), keep_blank_values=True)
        return {key: values[-1] for key, values in parsed.items()}

    def _create(self, form: dict[str, str]) -> httpx.Response:
        path = form.get("path", "")
        if form.get("isdir") == "1":
            if path in self.dirs:
                return httpx.Response(200, json={"errno": -8})
            self.dirs.add(path)
            return httpx.Response(200, json={"errno": 0})
        upload = self.uploads.get(form.get("uploadid", ""))
        if upload is None or upload["path"] != path:
            return httpx.Response(200, json={"errno": 31355})
        if int(form.get("size", "0")) != upload["size"]:
            return httpx.Response(200, json={"errno": 31365})
        if json.loads(form.get("block_list", "[]")) != upload["md5s"]:
            return httpx.Response(200, json={"errno": 31363})
        parts = upload["parts"]
        if sorted(parts.keys()) != list(range(len(upload["md5s"]))):
            return httpx.Response(200, json={"errno": 31363})
        data = b"".join(parts[i] for i in range(len(upload["md5s"])))
        self.files[path] = data
        return httpx.Response(200, json={"errno": 0, "path": path, "size": len(data), "fs_id": 1})

    def _precreate(self, form: dict[str, str]) -> httpx.Response:
        path = form.get("path", "")
        md5s = json.loads(form.get("block_list", "[]"))
        self._upload_seq += 1
        upload_id = f"upload-{self._upload_seq}"
        self.uploads[upload_id] = {
            "path": path,
            "size": int(form.get("size", "0")),
            "md5s": md5s,
            "parts": {},
        }
        return httpx.Response(
            200,
            json={
                "errno": 0,
                "path": path,
                "uploadid": upload_id,
                "block_list": list(range(len(md5s))),
            },
        )

    def _superfile2(self, request: httpx.Request, params: httpx.QueryParams) -> httpx.Response:
        upload = self.uploads.get(params.get("uploadid", ""))
        if upload is None or upload["path"] != params.get("path"):
            return httpx.Response(200, json={"errno": 31355})
        data = _multipart_file_bytes(request)
        index = int(params.get("partseq", "0"))
        digest = hashlib.md5(data).hexdigest()
        if digest != upload["md5s"][index]:
            return httpx.Response(200, json={"errno": 31363})
        upload["parts"][index] = data
        return httpx.Response(200, json={"md5": digest})

    def _filemetas(self, form: dict[str, str]) -> httpx.Response:
        targets = json.loads(form.get("target", "[]"))
        want_dlink = form.get("dlink") == "1"
        info = []
        for target in targets:
            if target in self.files:
                item: dict = {"errno": 0, "path": target, "size": len(self.files[target])}
                if want_dlink:
                    query = urlencode({"file": target, "sign": "abc"})
                    item["dlink"] = f"https://download.test/download?{query}"
                info.append(item)
            else:
                info.append({"errno": -9, "path": target})
        if info and all(item.get("errno") != 0 for item in info):
            return httpx.Response(200, json={"errno": 12, "info": info})
        return httpx.Response(200, json={"errno": 0, "info": info})

    def _filemanager(self, form: dict[str, str], opera: str | None) -> httpx.Response:
        if opera == "move":
            info = []
            for item in json.loads(form.get("filelist", "[]")):
                old_path = str(item.get("path") or "").rstrip("/")
                dest = str(item.get("dest") or "").rstrip("/")
                new_name = str(item.get("newname") or "")
                new_path = f"{dest}/{new_name}" if dest else new_name
                if old_path in self.files:
                    data = self.files.pop(old_path)
                    self.files[new_path] = data
                    info.append({"errno": 0, "path": old_path})
                    continue
                if old_path in self.dirs or any(d.startswith(old_path + "/") for d in self.dirs):
                    old_prefix = old_path + "/"
                    new_dirs = set()
                    for d in self.dirs:
                        if d == old_path:
                            new_dirs.add(new_path)
                        elif d.startswith(old_prefix):
                            new_dirs.add(new_path + d[len(old_path):])
                        else:
                            new_dirs.add(d)
                    self.dirs = new_dirs
                    moved_files = {}
                    for path, data in list(self.files.items()):
                        if path.startswith(old_prefix):
                            moved_files[new_path + path[len(old_path):]] = self.files.pop(path)
                    self.files.update(moved_files)
                    info.append({"errno": 0, "path": old_path})
                    continue
                info.append({"errno": -9, "path": old_path})
            return httpx.Response(200, json={"errno": 0, "info": info})
        if opera != "delete":
            return httpx.Response(200, json={"errno": 0, "info": []})
        info = []
        for target in json.loads(form.get("filelist", "[]")):
            if target.endswith("/"):
                target = target.rstrip("/")
            existed = self.files.pop(target, None) is not None
            if target in self.dirs:
                self.dirs.discard(target)
                existed = True
            prefix = target + "/"
            for path in [p for p in self.files if p.startswith(prefix)]:
                self.files.pop(path, None)
                existed = True
            for path in [p for p in self.dirs if p.startswith(prefix)]:
                self.dirs.discard(path)
                existed = True
            info.append({"errno": 0 if existed else -9, "path": target})
        return httpx.Response(200, json={"errno": 0, "info": info})

    def _download(self, request: httpx.Request) -> httpx.Response:
        self.download_requests.append(request)
        if request.headers.get("user-agent") != "pan.baidu.com":
            return httpx.Response(403, json={"errno": 31326})
        if not request.url.params.get("access_token"):
            return httpx.Response(401, json={"errno": 31045})
        path = request.url.params.get("file", "")
        if path not in self.files:
            return httpx.Response(404)
        data = self.files[path]
        range_header = request.headers.get("range")
        if range_header and range_header.startswith("bytes="):
            spec = range_header[len("bytes="):].split(",", 1)[0]
            start_part, _, end_part = spec.partition("-")
            if not start_part:
                suffix = int(end_part or "0")
                start = max(0, len(data) - suffix)
                end = len(data) - 1
            else:
                start = int(start_part)
                end = int(end_part) if end_part else len(data) - 1
            if start >= len(data):
                return httpx.Response(416, headers={"Content-Range": f"bytes */{len(data)}"})
            end = min(end, len(data) - 1)
            body = data[start:end + 1]
            return httpx.Response(
                206,
                content=body,
                headers={
                    "Content-Range": f"bytes {start}-{end}/{len(data)}",
                    "Content-Length": str(len(body)),
                    "Accept-Ranges": "bytes",
                },
            )
        return httpx.Response(200, content=data, headers={"Accept-Ranges": "bytes"})


def _multipart_file_bytes(request: httpx.Request) -> bytes:
    content_type = request.headers.get("content-type", "")
    match = re.search(r'boundary=([^;]+)', content_type)
    if not match:
        return b""
    boundary = match.group(1).strip('"').encode()
    raw = request.read()
    for part in raw.split(b"--" + boundary):
        if b'name="file"' in part:
            index = part.find(b"\r\n\r\n")
            if index < 0:
                continue
            content = part[index + 4:]
            return content[:-2] if content.endswith(b"\r\n") else content
    return b""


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


def _build_client(tmp_path):
    settings = Settings(data_dir=tmp_path, job_enable=False, debug=True)
    app = build_app(settings)
    client = TestClient(app)
    client.__enter__()
    password = app.state.initial_admin_password
    if password:
        assert client.post(
            "/api/auth/login",
            json={"username": "admin", "password": encode_web_password(password)},
        ).json()["success"] is True
        assert client.post(
            "/api/user-center/update-pwd", json={"newPassword": "Admin@1234"}
        ).json()["success"] is True
    assert client.post(
        "/api/auth/login",
        json={"username": "admin", "password": encode_web_password("Admin@1234")},
    ).json()["success"] is True
    return app, client


def _set_token(client, access: str = "access-1", refresh: str = "refresh-1", expires_at: int = 9999999999) -> None:
    resp = client.post(
        "/api/sys-config/update",
        json={
            "values": [
                {"key": "storage.baidu.access-token", "value": access},
                {"key": "storage.baidu.refresh-token", "value": refresh},
                {"key": "storage.baidu.token-expires-at", "value": expires_at},
                {"key": "storage.baidu.token-scope", "value": "basic netdisk"},
            ]
        },
    ).json()
    assert resp["success"] is True, resp


def _upload_by_session(client, filename: str, data: bytes, music_id: str | None = None) -> dict:
    payload = {"filename": filename, "size": len(data)}
    if music_id:
        payload["id"] = music_id
    prepared = client.post("/api/music/upload/prepare", json=payload).json()
    assert prepared["success"] is True, prepared
    info = prepared["data"]
    assert info["supported"] is True
    chunk_size = info["chunkSize"]
    for index in range(info["totalChunks"]):
        chunk = data[index * chunk_size:(index + 1) * chunk_size]
        resp = client.post(
            "/api/music/upload/chunk",
            params={"uploadId": info["uploadId"], "index": index},
            content=chunk,
            headers={"Content-Type": "application/octet-stream"},
        ).json()
        assert resp["success"] is True, resp
    completed = client.post("/api/music/upload/complete", json={"uploadId": info["uploadId"]}).json()
    assert completed["success"] is True, completed
    return completed["data"]


def test_music_baidu_chunked_upload_download_replace_delete(fake_baidu, tmp_path):
    app, client = _build_client(tmp_path)
    try:
        _set_token(client)
        data = b"ID3\x04" + b"x" * (4 * 1024 * 1024) + b"tail-bytes"
        music = _upload_by_session(client, "周杰伦 - 稻香.mp3", data)
        assert music["title"] == "稻香"
        assert music["artist"] == "周杰伦"
        assert music["format"] == "mp3"
        assert music["size"] == len(data)
        key = music["r2Key"]
        assert key == "baidu:音乐/周杰伦 - 稻香.mp3"
        assert music["version"].startswith("m-")
        remote = [path for path in fake_baidu.files if path == "/apps/music-test-app/音乐/周杰伦 - 稻香.mp3"]
        assert len(remote) == 1
        assert fake_baidu.files[remote[0]] == data
        cache_file = tmp_path / "baidu-cache" / "音乐" / "周杰伦 - 稻香.mp3"
        assert cache_file.read_bytes() == data

        # 不经过 SysFile：上传后不应产生 SysFile 记录
        with app.state.session_factory() as db:
            assert db.execute(select(SysFile)).scalars().all() == []

        music_id = music["id"]
        assert client.get(f"/api/music/file/{music_id}").content == data

        # 清掉本地缓存后再次播放：从百度网盘 dlink 回源下载并校验回写缓存
        cache_file.unlink()
        redownloaded = client.get(f"/api/music/file/{music_id}")
        assert redownloaded.status_code == 200
        assert redownloaded.content == data, redownloaded.text
        assert len(fake_baidu.download_requests) == 1
        assert fake_baidu.download_requests[0].headers.get("user-agent") == "pan.baidu.com"
        assert cache_file.read_bytes() == data

        # 更换音频：旧百度文件与旧缓存清理，新文件生成新的虚拟 id
        new_data = b"fLaC-new-content"
        replaced = _upload_by_session(client, "live.flac", new_data, music_id=music_id)
        replaced_id = replaced["id"]
        assert replaced_id != music_id
        assert replaced["format"] == "flac"
        assert replaced["r2Key"] == "baidu:音乐/live.flac"
        assert replaced["r2Key"] != key
        assert len(fake_baidu.files) == 1
        assert not cache_file.exists()
        assert client.get(f"/api/music/file/{replaced_id}").content == new_data

        # 删除音乐同时删除百度远端对象和本地缓存
        deleted = client.post("/api/music/delete", json={"id": replaced_id}).json()
        assert deleted["success"] is True
        assert fake_baidu.files == {}
        assert not (tmp_path / "baidu-cache" / "音乐" / "live.flac").exists()
    finally:
        client.__exit__(None, None, None)


def test_music_baidu_stream_ranges_without_cache(fake_baidu, tmp_path):
    app, client = _build_client(tmp_path)
    try:
        _set_token(client)
        data = bytes(range(64)) * 4
        music = _upload_by_session(client, "流媒体测试.mp3", data)
        music_id = music["id"]
        cache_file = tmp_path / "baidu-cache" / "音乐" / "流媒体测试.mp3"
        assert cache_file.exists()
        cache_file.unlink()

        # HEAD 只返回元数据，不触发百度回源下载
        head = client.head(f"/api/music/stream/{music_id}")
        assert head.status_code == 200
        assert head.headers["accept-ranges"] == "bytes"
        assert int(head.headers["content-length"]) == len(data)
        assert head.headers["content-type"].startswith("audio/mpeg")
        assert fake_baidu.download_requests == []

        # 完整 GET 流式转发，不写本地缓存
        full = client.get(f"/api/music/stream/{music_id}")
        assert full.status_code == 200
        assert full.headers["accept-ranges"] == "bytes"
        assert int(full.headers["content-length"]) == len(data)
        assert full.content == data
        assert not cache_file.exists()
        assert len(fake_baidu.download_requests) == 1

        # 闭区间、开放区间与后缀 Range
        part = client.get(f"/api/music/stream/{music_id}", headers={"Range": "bytes=10-25"})
        assert part.status_code == 206
        assert part.headers["content-range"] == f"bytes 10-25/{len(data)}"
        assert int(part.headers["content-length"]) == 16
        assert part.content == data[10:26]

        open_end = client.get(f"/api/music/stream/{music_id}", headers={"Range": "bytes=100-"})
        assert open_end.status_code == 206
        assert open_end.content == data[100:]

        suffix = client.get(f"/api/music/stream/{music_id}", headers={"Range": "bytes=-12"})
        assert suffix.status_code == 206
        assert suffix.headers["content-range"] == f"bytes {len(data) - 12}-{len(data) - 1}/{len(data)}"
        assert suffix.content == data[-12:]

        # 越界/非法 Range 返回 416
        bad = client.get(f"/api/music/stream/{music_id}", headers={"Range": f"bytes={len(data)}-"})
        assert bad.status_code == 416
        assert bad.headers["content-range"] == f"bytes */{len(data)}"
        multi = client.get(f"/api/music/stream/{music_id}", headers={"Range": "bytes=0-1,4-5"})
        assert multi.status_code == 416
        assert not cache_file.exists()
    finally:
        client.__exit__(None, None, None)


def test_music_baidu_direct_client_tickets(fake_baidu, tmp_path):
    app, client = _build_client(tmp_path)
    try:
        _set_token(client)
        data = b"ID3" + b"direct-client-bytes" * 100
        prepared = client.post(
            "/api/music/upload/direct/prepare",
            json={"filename": "周杰伦 - 晴天.mp3", "size": len(data)},
        ).json()
        assert prepared["success"] is True, prepared
        info = prepared["data"]
        assert info["supported"] is True
        assert info["objectName"] == "baidu:音乐/周杰伦 - 晴天.mp3"
        assert info["remotePath"] == "/apps/music-test-app/音乐/周杰伦 - 晴天.mp3"
        assert info["accessToken"] == "access-1"
        assert info["chunkSize"] == 4 * 1024 * 1024
        assert info["totalChunks"] == 1

        # 模拟原生客户端直接上传到百度网盘后回服务端登记
        fake_baidu.files[info["remotePath"]] = data
        completed = client.post(
            "/api/music/upload/direct/complete",
            json={"uploadId": info["uploadId"]},
        ).json()
        assert completed["success"] is True, completed
        music = completed["data"]
        assert music["r2Key"] == info["objectName"]
        assert music["title"] == "晴天"
        assert music["size"] == len(data)
        with app.state.session_factory() as db:
            assert db.execute(select(SysFile)).scalars().all() == []

        token_resp = client.post("/api/music/baidu/token").json()
        assert token_resp["success"] is True
        token_data = token_resp["data"]
        assert token_data["supported"] is True
        assert token_data["accessToken"] == "access-1"
        assert token_data["appName"] == "music-test-app"
        assert token_data["rootPath"] == "/apps/music-test-app"
        assert isinstance(token_data["expiresAt"], int)

        ticket_resp = client.post("/api/music/download/ticket", json={"id": music["id"]}).json()
        assert ticket_resp["success"] is True, ticket_resp
        ticket = ticket_resp["data"]
        assert ticket["supported"] is True
        assert ticket["version"] == music["version"]
        assert ticket["size"] == len(data)
        assert ticket["headers"]["User-Agent"] == "pan.baidu.com"
        assert "access_token=access-1" in ticket["url"]
        with httpx.Client(transport=httpx.MockTransport(fake_baidu.handler)) as dl:
            downloaded = dl.get(ticket["url"], headers=ticket["headers"])
            assert downloaded.status_code == 200
            assert downloaded.content == data

        # 远端不存在或大小不一致时拒绝登记
        missing_prepare = client.post(
            "/api/music/upload/direct/prepare",
            json={"filename": "missing.mp3", "size": 10},
        ).json()["data"]
        missing_complete = client.post(
            "/api/music/upload/direct/complete",
            json={"uploadId": missing_prepare["uploadId"]},
        ).json()
        assert missing_complete["success"] is False
        assert "远端文件不存在" in missing_complete["message"]

        wrong_prepare = client.post(
            "/api/music/upload/direct/prepare",
            json={"filename": "wrong.mp3", "size": 10},
        ).json()["data"]
        fake_baidu.files[wrong_prepare["remotePath"]] = b"123"
        wrong_complete = client.post(
            "/api/music/upload/direct/complete",
            json={"uploadId": wrong_prepare["uploadId"]},
        ).json()
        assert wrong_complete["success"] is False
        assert "大小不一致" in wrong_complete["message"]

        missing_ticket = client.post("/api/music/download/ticket", json={"id": "missing-music-id"}).json()
        assert missing_ticket["success"] is False
    finally:
        client.__exit__(None, None, None)


def test_music_baidu_token_endpoint_force_refresh(fake_baidu, tmp_path):
    app, client = _build_client(tmp_path)
    try:
        _set_token(client)
        first = client.post("/api/music/baidu/token").json()
        assert first["success"] is True, first
        assert first["data"]["accessToken"] == "access-1"
        assert fake_baidu.refresh_calls == 0

        refreshed = client.post("/api/music/baidu/token", params={"force": "true"}).json()
        assert refreshed["success"] is True, refreshed
        data = refreshed["data"]
        assert data["supported"] is True
        assert data["accessToken"] == "access-2"
        assert data["appName"] == "music-test-app"
        assert data["rootPath"] == "/apps/music-test-app"
        assert isinstance(data["expiresAt"], int)
        assert fake_baidu.refresh_calls == 1
    finally:
        client.__exit__(None, None, None)



def test_storage_baidu_generic_token_and_ticket(fake_baidu, tmp_path):
    app, client = _build_client(tmp_path)
    try:
        _set_token(client)
        data = b"ID3" + b"generic-ticket" * 80
        prepared = client.post(
            "/api/music/upload/direct/prepare",
            json={"filename": "Generic - Song.mp3", "size": len(data)},
        ).json()
        assert prepared["success"] is True, prepared
        info = prepared["data"]
        fake_baidu.files[info["remotePath"]] = data
        completed = client.post("/api/music/upload/direct/complete", json={"uploadId": info["uploadId"]}).json()
        assert completed["success"] is True, completed
        music = completed["data"]

        token_resp = client.post("/api/storage/baidu/token").json()
        assert token_resp["success"] is True, token_resp
        assert token_resp["data"]["supported"] is True
        assert token_resp["data"]["accessToken"] == "access-1"
        assert token_resp["data"]["appName"] == "music-test-app"

        ticket_resp = client.post("/api/storage/baidu/ticket", json={"area": "music", "id": music["id"]}).json()
        assert ticket_resp["success"] is True, ticket_resp
        ticket = ticket_resp["data"]
        assert ticket["supported"] is True
        assert ticket["area"] == "music"
        assert ticket["key"] == music["r2Key"]
        assert ticket["filename"] == music["filename"]
        assert "access_token=access-1" in ticket["url"]

        # 通过 key 也可解析（netdisk/music/book 均为 baidu: key）
        by_key = client.post("/api/storage/baidu/ticket", json={"area": "music", "key": music["r2Key"]}).json()
        assert by_key["success"] is True, by_key
        assert by_key["data"]["key"] == music["r2Key"]

        bad_area = client.post("/api/storage/baidu/ticket", json={"area": "book", "key": music["r2Key"]}).json()
        assert bad_area["success"] is False
    finally:
        client.__exit__(None, None, None)

def test_music_baidu_session_validation(fake_baidu, tmp_path):
    app, client = _build_client(tmp_path)
    try:
        _set_token(client)
        prepared = client.post(
            "/api/music/upload/prepare",
            json={"filename": "demo.mp3", "size": 100},
        ).json()
        assert prepared["success"] is True
        info = prepared["data"]
        wrong = client.post(
            "/api/music/upload/chunk",
            params={"uploadId": info["uploadId"], "index": 0},
            content=b"short",
            headers={"Content-Type": "application/octet-stream"},
        ).json()
        assert wrong["success"] is False
        missing = client.post(
            "/api/music/upload/complete",
            json={"uploadId": info["uploadId"]},
        ).json()
        assert missing["success"] is False
        assert "缺少分片" in missing["message"]

        uploaded = _upload_by_session(client, "one.mp3", b"small-audio")
        assert uploaded["size"] == len(b"small-audio")
        assert fake_baidu.files
    finally:
        client.__exit__(None, None, None)


def test_music_baidu_token_refresh_before_read(fake_baidu, tmp_path):
    app, client = _build_client(tmp_path)
    try:
        _set_token(client)
        data = b"audio-after-refresh"
        music = _upload_by_session(client, "刷新测试.mp3", data)
        assert client.get(f"/api/music/file/{music['id']}").content == data
        cache_file = tmp_path / "baidu-cache" / "音乐" / "刷新测试.mp3"
        cache_file.unlink()
        _set_token(client, expires_at=1)
        resp = client.get(f"/api/music/file/{music['id']}")
        assert resp.status_code == 200
        assert resp.content == data, resp.text
        assert fake_baidu.refresh_calls == 1
        from open_admin.core.config_specs import ConfigService

        with app.state.session_factory() as db:
            config = ConfigService(db)
            assert config.get("storage.baidu.access-token") == "access-2"
            assert config.get("storage.baidu.refresh-token") == "refresh-2"
    finally:
        client.__exit__(None, None, None)


def test_music_storage_config_from_admin_panel(monkeypatch, fake_baidu, tmp_path):
    for name in (
        "SYS_STORAGE_BACKEND",
        "SYS_MUSIC_STORE_TYPE",
        "SYS_FILE_BAIDU_APP_KEY",
        "SYS_FILE_BAIDU_SECRET_KEY",
        "SYS_FILE_BAIDU_APP_NAME",
        "SYS_FILE_BAIDU_CACHE_MAX_MB",
    ):
        monkeypatch.delenv(name, raising=False)
    app, client = _build_client(tmp_path)
    try:
        # 未配置时 prepare 返回不支持
        initial = client.post(
            "/api/music/upload/prepare",
            json={"filename": "admin-config.mp3", "size": 100},
        ).json()
        assert initial["success"] is True
        assert initial["data"] == {"supported": False}

        updated = client.post(
            "/api/sys-config/update",
            json={
                "values": [
                    {"key": "storage.store-type", "value": "BAIDU"},
                    {"key": "storage.baidu.app-key", "value": "test-app-key"},
                    {"key": "storage.baidu.secret-key", "value": "test-secret-key"},
                    {"key": "storage.baidu.app-name", "value": "music-test-app"},
                    {"key": "storage.baidu.cache-max-mb", "value": 32},
                    {"key": "storage.baidu.access-token", "value": "access-1"},
                    {"key": "storage.baidu.refresh-token", "value": "refresh-1"},
                    {"key": "storage.baidu.token-expires-at", "value": 9999999999},
                    {"key": "storage.baidu.token-scope", "value": "basic netdisk"},
                ]
            },
        ).json()
        assert updated["success"] is True, updated

        items = client.get("/api/sys-config/items").json()["data"]["groups"]
        storage_group = next(group for group in items if group["code"] == "storage")
        secret_item = next(item for item in storage_group["items"] if item["key"] == "storage.baidu.secret-key")
        assert secret_item["secret"] is True
        assert secret_item["value"] is None
        assert secret_item["hasValue"] is True

        prepared = client.post(
            "/api/music/upload/prepare",
            json={"filename": "admin-config.mp3", "size": 100},
        ).json()
        assert prepared["success"] is True, prepared
        assert prepared["data"]["supported"] is True
        assert prepared["data"]["uploadId"]

        direct = client.post(
            "/api/music/upload/direct/prepare",
            json={"filename": "admin-config.mp3", "size": 100},
        ).json()
        assert direct["success"] is True, direct
        assert direct["data"]["supported"] is True
        assert direct["data"]["accessToken"] == "access-1"
        assert direct["data"]["remotePath"].startswith("/apps/music-test-app/")

        back = client.post(
            "/api/sys-config/update",
            json={"values": [{"key": "storage.store-type", "value": "LEGACY"}]},
        ).json()
        assert back["success"] is True
        legacy = client.post(
            "/api/music/upload/prepare",
            json={"filename": "admin-config.mp3", "size": 100},
        ).json()
        assert legacy["success"] is True
        assert legacy["data"] == {"supported": False}
    finally:
        client.__exit__(None, None, None)


def test_baidu_oauth_callback_saves_token_to_admin_config(fake_baidu, tmp_path):
    app, client = _build_client(tmp_path)
    try:
        status = client.get("/api/storage/baidu/status").json()["data"]
        assert status["configured"] is True
        assert status["authorized"] is False

        auth = client.post("/api/storage/baidu/authorize").json()
        assert auth["success"] is True, auth
        state = auth["data"]["state"]
        assert "scope=basic%2Cnetdisk" in auth["data"]["url"] or "scope=basic,netdisk" in auth["data"]["url"]

        callback = client.get(
            "/api/storage/baidu/oauth/callback",
            params={"code": "good-code", "state": state},
            follow_redirects=False,
        )
        assert callback.status_code == 302
        assert callback.headers["location"].startswith("/system/config?baidu=ok")

        from open_admin.core.config_specs import ConfigService

        with app.state.session_factory() as db:
            config = ConfigService(db)
            assert config.get("storage.baidu.access-token") == "access-oauth"
            assert config.get("storage.baidu.refresh-token") == "refresh-oauth"
            assert int(config.get("storage.baidu.token-expires-at") or 0) > 0
            assert config.get("storage.baidu.token-scope") == "basic netdisk"

        status = client.get("/api/storage/baidu/status").json()["data"]
        assert status["authorized"] is True
        assert status["lastError"] is None
        direct = client.post(
            "/api/music/upload/direct/prepare",
            json={"filename": "oauth.mp3", "size": 100},
        ).json()
        assert direct["success"] is True, direct
        assert direct["data"]["accessToken"] == "access-oauth"

        cleared = client.post("/api/storage/baidu/clear").json()
        assert cleared["success"] is True
        status = client.get("/api/storage/baidu/status").json()["data"]
        assert status["authorized"] is False

        bad = client.get(
            "/api/storage/baidu/oauth/callback",
            params={"code": "bad", "state": "invalid"},
            follow_redirects=False,
        )
        assert bad.status_code == 302
        assert bad.headers["location"].startswith("/system/config?baidu=error")
    finally:
        client.__exit__(None, None, None)




def _minimal_epub_bytes() -> bytes:
    import io
    import zipfile

    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as zf:
        zf.writestr("mimetype", "application/epub+zip")
        zf.writestr(
            "META-INF/container.xml",
            """<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>""",
        )
        zf.writestr(
            "OEBPS/content.opf",
            """<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>测试之书</dc:title>
    <dc:creator>作者甲</dc:creator>
    <dc:identifier id="bookid">9781234567890</dc:identifier>
  </metadata>
  <manifest><item id="c1" href="chapter1.xhtml" media-type="application/xhtml+xml"/></manifest>
  <spine><itemref idref="c1"/></spine>
</package>""",
        )
        zf.writestr("OEBPS/chapter1.xhtml", "<html xmlns='http://www.w3.org/1999/xhtml'><body><p>第一章</p></body></html>")
    return buffer.getvalue()


def test_book_uses_generic_baidu_storage(fake_baidu, tmp_path):
    import shutil

    app, client = _build_client(tmp_path)
    try:
        _set_token(client)
        epub = _minimal_epub_bytes()
        uploaded = client.post(
            "/api/book/upload",
            files={"file": ("测试之书.epub", epub, "application/epub+zip")},
        ).json()
        assert uploaded["success"] is True, uploaded
        book = uploaded["data"]
        book_id = book["id"]
        key = book["r2Key"]
        assert key == "baidu:书籍/测试之书.epub"
        assert book["version"].startswith("baidu-")
        remote_path = "/apps/music-test-app/书籍/测试之书.epub"
        assert fake_baidu.files[remote_path] == epub
        assert client.get(f"/api/book/file/{book_id}").content == epub

        # 清掉本地缓存后从百度回源读取
        for name in ("baidu-cache", "book_cache"):
            shutil.rmtree(tmp_path / name, ignore_errors=True)
        before_downloads = len(fake_baidu.download_requests)
        fetched = client.get(f"/api/book/file/{book_id}")
        assert fetched.status_code == 200 and fetched.content == epub
        assert len(fake_baidu.download_requests) > before_downloads

        # 不经过 SysFile，也不写任何书籍元数据表
        with app.state.session_factory() as db:
            assert db.execute(select(SysFile)).scalars().all() == []
    finally:
        client.__exit__(None, None, None)


def test_duplicate_baidu_filename_rejected(fake_baidu, tmp_path):
    app, client = _build_client(tmp_path)
    try:
        _set_token(client)
        epub = _minimal_epub_bytes()
        first = client.post(
            "/api/book/upload",
            files={"file": ("同名书.epub", epub, "application/epub+zip")},
        ).json()
        assert first["success"] is True, first
        second = client.post(
            "/api/book/upload",
            files={"file": ("同名书.epub", epub + b"x", "application/epub+zip")},
        ).json()
        assert second["success"] is False
        assert "同名" in second["message"]

        prep = client.post(
            "/api/music/upload/prepare",
            json={"filename": "同名歌.mp3", "size": 10},
        ).json()
        assert prep["success"] is True
        info = prep["data"]
        client.post(
            "/api/music/upload/chunk",
            params={"uploadId": info["uploadId"], "index": 0},
            content=b"0123456789",
            headers={"Content-Type": "application/octet-stream"},
        )
        done = client.post("/api/music/upload/complete", json={"uploadId": info["uploadId"]}).json()
        assert done["success"] is True, done
        dup_prep = client.post(
            "/api/music/upload/prepare",
            json={"filename": "同名歌.mp3", "size": 10},
        ).json()
        assert dup_prep["success"] is False
        assert "同名" in dup_prep["message"]
    finally:
        client.__exit__(None, None, None)

def test_music_lrc_upload_batch_download_and_delete(fake_baidu, tmp_path):
    app, client = _build_client(tmp_path)
    try:
        _set_token(client)
        music = _upload_by_session(client, "周杰伦 - 晴天.mp3", b"ID3" + b"a" * 100)
        assert music["hasLrc"] is False
        lrc_text = "[00:01.00]故事的小黄花\n[00:05.50]从出生那年就飘着\n"
        up = client.post(
            "/api/music/lrc/upload",
            data={"id": music["id"]},
            files={"file": ("周杰伦 - 晴天.lrc", lrc_text.encode("gb18030"), "text/plain")},
        ).json()
        assert up["success"] is True, up
        assert up["data"]["hasLrc"] is True
        assert up["data"]["lrcFilename"] == "周杰伦 - 晴天.lrc"
        assert up["data"]["lrcVersion"].startswith("lrc-")
        assert fake_baidu.files["/apps/music-test-app/音乐/周杰伦 - 晴天.lrc"].decode("utf-8") == lrc_text.strip()
        got = client.get(f"/api/music/lrc/{music['id']}")
        assert got.status_code == 200
        assert got.text == lrc_text.strip()
        assert got.headers["x-music-lyric-version"] == up["data"]["lrcVersion"]

        music2 = _upload_by_session(client, "周杰伦 - 七里香.mp3", b"ID3" + b"b" * 100)
        batch = client.post(
            "/api/music/lrc/batch-upload",
            files=[
                ("files", ("周杰伦 - 七里香.lrc", "[00:02.00]窗外的麻雀".encode(), "text/plain")),
                ("files", ("不存在.lrc", b"[00:01.00]x", "text/plain")),
            ],
        ).json()
        assert batch["success"] is True, batch
        assert batch["data"]["success"] == 1
        assert len(batch["data"]["failed"]) == 1
        assert "未找到同名歌曲" in batch["data"]["failed"][0]["message"]
        assert client.get(f"/api/music/lrc/{music2['id']}").text == "[00:02.00]窗外的麻雀"

        deleted_lrc = client.post("/api/music/lrc/delete", json={"id": music["id"]}).json()
        assert deleted_lrc["success"] is True
        assert deleted_lrc["data"]["hasLrc"] is False
        assert "/apps/music-test-app/音乐/周杰伦 - 晴天.lrc" not in fake_baidu.files
        assert client.get(f"/api/music/lrc/{music['id']}").status_code == 404

        # 删除音乐时一并清理歌词
        assert client.post("/api/music/delete", json={"id": music2["id"]}).json()["success"] is True
        assert "/apps/music-test-app/音乐/周杰伦 - 七里香.lrc" not in fake_baidu.files
    finally:
        client.__exit__(None, None, None)




def _mp3_with_empty_id3(tmp_path) -> bytes:
    from mutagen.id3 import ID3

    path = tmp_path / "empty-tag.mp3"
    path.write_bytes(b"\xff\xfb\x90\x00" + b"\x00" * 256)
    ID3().save(str(path), v2_version=3)
    return path.read_bytes()


def test_music_auto_lyrics_and_metadata(fake_baidu, monkeypatch, tmp_path):
    from mutagen.id3 import ID3

    def online_handler(request: httpx.Request) -> httpx.Response:
        if request.url.host == "lrclib.net" and request.url.path == "/api/search":
            track = request.url.params.get("track_name")
            artist = request.url.params.get("artist_name")
            if track == "晴天" and artist == "周杰伦":
                return httpx.Response(
                    200,
                    json=[
                        {
                            "id": 1,
                            "trackName": "晴天",
                            "artistName": "周杰伦",
                            "albumName": "叶惠美",
                            "duration": 270.0,
                            "syncedLyrics": "[00:01.00]故事的小黄花\n[00:05.00]从出生那年就飘着",
                            "plainLyrics": "故事的小黄花\n从出生那年就飘着",
                        }
                    ],
                )
            return httpx.Response(200, json=[])
        return httpx.Response(404, json={})

    monkeypatch.setattr(music_online, "_HTTP_TRANSPORT", httpx.MockTransport(online_handler))
    app, client = _build_client(tmp_path)
    try:
        _set_token(client)
        audio = _mp3_with_empty_id3(tmp_path)
        music = _upload_by_session(client, "周杰伦 - 晴天.mp3", audio)
        assert music["hasLrc"] is False
        assert "metaVersion" not in music
        assert "metaKey" not in music
        assert music["hasTags"] is False

        auto_lrc = client.post("/api/music/lrc/auto", json={"id": music["id"]}).json()
        assert auto_lrc["success"] is True, auto_lrc
        assert auto_lrc["data"]["success"] == 1
        assert auto_lrc["data"]["item"]["hasLrc"] is True
        lrc_key = "/apps/music-test-app/音乐/周杰伦 - 晴天.lrc"
        assert "故事的小黄花" in fake_baidu.files[lrc_key].decode("utf-8")
        assert "故事的小黄花" in client.get(f"/api/music/lrc/{music['id']}").text

        skipped = client.post("/api/music/lrc/auto", json={"id": music["id"]}).json()
        assert skipped["data"]["skipped"] == 1
        assert skipped["data"]["success"] == 0

        meta = client.post(
            "/api/music/metadata/auto",
            json={"id": music["id"], "overwrite": True},
        ).json()
        assert meta["success"] is True, meta
        assert meta["data"]["success"] == 1, meta
        assert meta["data"]["results"][0]["album"] == "叶惠美"
        assert meta["data"]["results"][0]["lyricsSaved"] is True
        assert meta["data"]["results"][0]["duration"] == 270
        assert meta["data"]["item"]["album"] == "叶惠美"
        assert meta["data"]["item"]["duration"] is None
        assert meta["data"]["item"]["hasTags"] is True
        assert "metaVersion" not in meta["data"]["item"]
        meta_key = "/apps/music-test-app/音乐/周杰伦 - 晴天.meta.json"
        assert meta_key not in fake_baidu.files

        audio_key = "/apps/music-test-app/音乐/周杰伦 - 晴天.mp3"
        check_path = tmp_path / "check-tag.mp3"
        check_path.write_bytes(fake_baidu.files[audio_key])
        tags = ID3(str(check_path))
        assert tags.getall("TIT2")[0].text == ["晴天"]
        assert tags.getall("TPE1")[0].text == ["周杰伦"]
        assert tags.getall("TALB")[0].text == ["叶惠美"]
        assert "故事的小黄花" in tags.getall("USLT")[0].text

        page = client.post("/api/music/page", params={"page": 1, "size": 20}, json={}).json()["data"]
        item = page["content"][0]
        assert item["title"] == "晴天"
        assert item["artist"] == "周杰伦"
        assert item["album"] == "叶惠美"
        assert item["duration"] is None
        assert item["hasTags"] is True
        assert "metaKey" not in item
        assert "metaVersion" not in item

        assert client.post("/api/music/delete", json={"id": music["id"]}).json()["success"] is True
        assert audio_key not in fake_baidu.files
        assert lrc_key not in fake_baidu.files
    finally:
        client.__exit__(None, None, None)


def test_music_directory_scan_direct_netdisk_files(fake_baidu, tmp_path):
    app, client = _build_client(tmp_path)
    try:
        _set_token(client)
        audio_key = "/apps/music-test-app/音乐/王菲 - 红豆.mp3"
        lrc_key = "/apps/music-test-app/音乐/王菲 - 红豆.lrc"
        fake_baidu.files[audio_key] = b"ID3" + b"red-bean" * 20
        fake_baidu.files[lrc_key] = "[00:01.00]还没好好地感受".encode("utf-8")
        page = client.post("/api/music/page", params={"page": 1, "size": 20}, json={}).json()["data"]
        assert page["totalElements"] == 1
        item = page["content"][0]
        assert item["title"] == "红豆"
        assert item["artist"] == "王菲"
        assert item["r2Key"] == "baidu:音乐/王菲 - 红豆.mp3"
        assert item["hasLrc"] is True
        assert item["lrcFilename"] == "王菲 - 红豆.lrc"
        assert client.get(f"/api/music/file/{item['id']}").content == fake_baidu.files[audio_key]
        assert client.get(f"/api/music/lrc/{item['id']}").text == "[00:01.00]还没好好地感受"
        # 直接在网盘删除文件后列表立即消失
        fake_baidu.files.pop(audio_key)
        page2 = client.post("/api/music/page", params={"page": 1, "size": 20}, json={}).json()["data"]
        # 只剩 lrc 时不应被当作音乐
        assert page2["totalElements"] == 0
    finally:
        client.__exit__(None, None, None)


def test_music_requires_baidu_directory_backend(monkeypatch, tmp_path):
    monkeypatch.delenv("SYS_STORAGE_BACKEND", raising=False)
    monkeypatch.delenv("SYS_MUSIC_STORE_TYPE", raising=False)
    app, client = _build_client(tmp_path)
    try:
        resp = client.post(
            "/api/music/upload/prepare",
            json={"filename": "legacy.mp3", "size": 10},
        ).json()
        assert resp["success"] is True
        assert resp["data"] == {"supported": False}
        uploaded = client.post(
            "/api/music/upload",
            files={"file": ("旧歌.mp3", b"legacy-bytes", "audio/mpeg")},
        ).json()
        assert uploaded["success"] is False
        assert "百度网盘目录" in uploaded["message"]
    finally:
        client.__exit__(None, None, None)
