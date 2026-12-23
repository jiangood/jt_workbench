from __future__ import annotations

import hashlib
import json
import re
from urllib.parse import parse_qs, urlencode

import httpx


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
