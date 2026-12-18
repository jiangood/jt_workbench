#!/usr/bin/env python3
"""百度网盘音乐存储最小化验证脚本（不接入 jt_workbench 业务 / SysFile）。

只验证官方开放平台的 OAuth、音乐文件分片上传、dlink 下载、校验与删除链路。
需要环境变量：
  SYS_FILE_BAIDU_APP_KEY      开放平台 AppKey
  SYS_FILE_BAIDU_SECRET_KEY   开放平台 SecretKey
  SYS_FILE_BAIDU_APP_NAME     申请接入时的产品名称（对应 /apps/<产品名称>）
  SYS_FILE_BAIDU_REDIRECT_URI 控制台配置的授权回调地址
  SYS_FILE_BAIDU_TOKEN_FILE   可选，令牌保存路径

示例（拿到凭证后）：
  python scripts/baidu_music_probe.py auth-url
  python scripts/baidu_music_probe.py exchange-code --code <授权码>
  python scripts/baidu_music_probe.py roundtrip --file /path/to/song.mp3

无凭证时可先运行内置模拟自检：
  python scripts/baidu_music_probe.py self-test
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import secrets
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, parse_qsl, urlencode, urlsplit, urlunsplit

import httpx

AUTH_BASE = "https://openapi.baidu.com"
API_BASE = "https://pan.baidu.com"
PCS_BASE = "https://d.pcs.baidu.com"
SCOPE = "basic,netdisk"
USER_AGENT = "pan.baidu.com"
BLOCK_SIZE = 4 * 1024 * 1024
MAX_BLOCKS = 1024
TOKEN_ERRORS = {-6, 20016, 31045}


class ProbeError(RuntimeError):
    pass


def _errno(data: Any) -> int | None:
    if not isinstance(data, dict):
        return None
    for key in ("errno", "error_code"):
        if data.get(key) is not None:
            try:
                return int(data[key])
            except (TypeError, ValueError):
                return None
    return None


def _oauth_error(data: Any) -> str:
    if isinstance(data, dict) and data.get("error"):
        return str(data.get("error_description") or data.get("error"))
    return ""


@dataclass(frozen=True)
class Config:
    app_key: str
    secret_key: str
    app_name: str
    redirect_uri: str
    token_file: Path

    @classmethod
    def from_env(cls) -> "Config":
        token_raw = (os.environ.get("SYS_FILE_BAIDU_TOKEN_FILE") or "").strip()
        token_file = (
            Path(token_raw)
            if token_raw
            else Path.home() / ".config" / "jt-workbench" / "baidu-music-probe-token.json"
        )
        return cls(
            app_key=(os.environ.get("SYS_FILE_BAIDU_APP_KEY") or "").strip(),
            secret_key=(os.environ.get("SYS_FILE_BAIDU_SECRET_KEY") or "").strip(),
            app_name=(os.environ.get("SYS_FILE_BAIDU_APP_NAME") or "").strip().strip("/"),
            redirect_uri=(os.environ.get("SYS_FILE_BAIDU_REDIRECT_URI") or "").strip(),
            token_file=token_file,
        )

    @property
    def root(self) -> str:
        return f"/apps/{self.app_name}"

    def require(self, *, redirect: bool = True) -> None:
        missing = []
        if not self.app_key:
            missing.append("SYS_FILE_BAIDU_APP_KEY")
        if not self.secret_key:
            missing.append("SYS_FILE_BAIDU_SECRET_KEY")
        if not self.app_name:
            missing.append("SYS_FILE_BAIDU_APP_NAME")
        if redirect and not self.redirect_uri:
            missing.append("SYS_FILE_BAIDU_REDIRECT_URI")
        if missing:
            raise ProbeError("缺少环境变量：" + "、".join(missing))


class ProbeClient:
    def __init__(self, config: Config, transport: httpx.BaseTransport | None = None):
        self.config = config
        self.transport = transport

    # ---------------------------------------------------------------- token
    def _http(self, timeout: float | httpx.Timeout = 30.0) -> httpx.Client:
        return httpx.Client(
            timeout=timeout,
            transport=self.transport,
            follow_redirects=True,
            headers={"User-Agent": USER_AGENT},
        )

    def load_token(self) -> dict[str, Any] | None:
        try:
            data = json.loads(self.config.token_file.read_text(encoding="utf-8"))
        except (FileNotFoundError, OSError, ValueError):
            return None
        return data if isinstance(data, dict) else None

    def save_token(self, data: dict[str, Any]) -> None:
        path = self.config.token_file
        path.parent.mkdir(parents=True, exist_ok=True)
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(data, handle, ensure_ascii=False, indent=2)
        os.chmod(path, 0o600)

    def auth_url(self) -> str:
        self.config.require()
        params = {
            "response_type": "code",
            "client_id": self.config.app_key,
            "redirect_uri": self.config.redirect_uri,
            "scope": SCOPE,
            "state": secrets.token_urlsafe(12),
        }
        return f"{AUTH_BASE}/oauth/2.0/authorize?{urlencode(params)}"

    def exchange_code(self, code: str) -> dict[str, Any]:
        self.config.require()
        params = {
            "grant_type": "authorization_code",
            "code": code,
            "client_id": self.config.app_key,
            "client_secret": self.config.secret_key,
            "redirect_uri": self.config.redirect_uri,
        }
        try:
            with self._http(30.0) as client:
                resp = client.get(f"{AUTH_BASE}/oauth/2.0/token", params=params)
        except httpx.HTTPError as exc:
            raise ProbeError("授权失败：网络错误") from exc
        try:
            payload = resp.json()
        except Exception:
            payload = {}
        if resp.status_code >= 400 or not isinstance(payload, dict) or not payload.get("access_token"):
            raise ProbeError("授权失败：" + (_oauth_error(payload) or f"HTTP {resp.status_code}"))
        token = self._token_from(payload)
        self.save_token(token)
        return token

    def _token_from(self, payload: dict[str, Any], previous: dict[str, Any] | None = None) -> dict[str, Any]:
        try:
            expires_in = int(payload.get("expires_in") or 2592000)
        except (TypeError, ValueError):
            expires_in = 2592000
        refresh = payload.get("refresh_token") or (previous or {}).get("refresh_token")
        return {
            "app_key": self.config.app_key,
            "access_token": str(payload.get("access_token") or ""),
            "refresh_token": str(refresh) if refresh else None,
            "expires_at": time.time() + expires_in,
            "scope": payload.get("scope") or (previous or {}).get("scope"),
        }

    def _refresh(self, token: dict[str, Any]) -> dict[str, Any]:
        refresh_token = str(token.get("refresh_token") or "").strip()
        if not refresh_token:
            raise ProbeError("access_token 已过期且没有 refresh_token，请重新授权")
        payload: dict[str, Any] = {}
        status = 0
        with self._http(30.0) as client:
            resp = client.post(
                f"{API_BASE}/xpan/oauth/refreshtoken",
                json={
                    "client_id": self.config.app_key,
                    "client_secret": self.config.secret_key,
                    "refresh_token": refresh_token,
                },
            )
            if resp.status_code in (404, 405):
                resp = client.get(
                    f"{AUTH_BASE}/oauth/2.0/token",
                    params={
                        "grant_type": "refresh_token",
                        "refresh_token": refresh_token,
                        "client_id": self.config.app_key,
                        "client_secret": self.config.secret_key,
                    },
                )
            status = resp.status_code
            try:
                payload = resp.json()
            except Exception:
                payload = {}
        if status >= 400 or not payload.get("access_token"):
            raise ProbeError("刷新授权失败，请重新执行 auth-url / exchange-code")
        new_token = self._token_from(payload, previous=token)
        self.save_token(new_token)
        return new_token

    def access_token(self, force: bool = False) -> str:
        token = self.load_token()
        if not token:
            raise ProbeError("尚未授权，请先执行 auth-url 与 exchange-code")
        if token.get("app_key") and token.get("app_key") != self.config.app_key:
            raise ProbeError("本地令牌与应用 AppKey 不匹配，请重新授权")
        if force or not token.get("access_token"):
            token = self._refresh(token)
            return str(token["access_token"])
        try:
            expires_at = float(token.get("expires_at") or 0)
        except (TypeError, ValueError):
            expires_at = 0
        if expires_at <= time.time() + 300:
            token = self._refresh(token)
        return str(token["access_token"])

    # ---------------------------------------------------------------- api
    def _send(
        self,
        method: str,
        url: str,
        token: str,
        *,
        params: dict[str, Any] | None = None,
        data: dict[str, Any] | None = None,
        files: dict[str, Any] | None = None,
        timeout: float = 30.0,
    ) -> tuple[int, Any]:
        query = dict(params or {})
        query["access_token"] = token
        try:
            with self._http(timeout) as client:
                resp = client.request(method, url, params=query, data=data, files=files)
        except httpx.HTTPError as exc:
            raise ProbeError("请求百度网盘失败：网络错误") from exc
        try:
            payload = resp.json()
        except Exception:
            payload = {}
        return resp.status_code, payload

    def _call(self, what: str, send) -> dict[str, Any]:
        token = self.access_token()
        status, payload = send(token)
        if status == 401 or _errno(payload) in TOKEN_ERRORS:
            token = self.access_token(force=True)
            status, payload = send(token)
        errno = _errno(payload)
        if errno in TOKEN_ERRORS or errno in (110, 111, 20017):
            raise ProbeError(f"{what}失败：授权已失效，请重新授权（错误码 {errno}）")
        if not isinstance(payload, dict):
            payload = {}
        if status >= 400 and errno is None and not _oauth_error(payload):
            raise ProbeError(f"{what}失败：HTTP {status}")
        return payload

    def _expect_ok(self, what: str, payload: dict[str, Any], allow: tuple[int, ...] = ()) -> None:
        errno = _errno(payload)
        if errno in (0, None) or errno in allow:
            return
        message = payload.get("errmsg") or payload.get("show_msg") or payload.get("error_msg") or _oauth_error(payload)
        raise ProbeError(f"{what}失败（错误码 {errno}）" + (f"：{message}" if message else ""))

    def _ensure_dirs(self, remote_path: str) -> None:
        parent = remote_path.rsplit("/", 1)[0]
        prefix = self.config.root + "/"
        if not parent.startswith(prefix):
            return
        current = self.config.root
        for segment in parent[len(prefix):].split("/"):
            current = f"{current}/{segment}"
            payload = self._call(
                "创建目录",
                lambda token, directory=current: self._send(
                    "POST",
                    f"{API_BASE}/rest/2.0/xpan/file",
                    token,
                    params={"method": "create"},
                    data={"path": directory, "size": "0", "isdir": "1", "rtype": "3"},
                ),
            )
            self._expect_ok("创建目录", payload, allow=(-8,))

    def _locate_upload(self, remote_path: str, upload_id: str) -> str:
        payload = self._call(
            "获取上传域名",
            lambda token: self._send(
                "GET",
                f"{PCS_BASE}/rest/2.0/pcs/file",
                token,
                params={
                    "method": "locateupload",
                    "appid": "250528",
                    "path": remote_path,
                    "uploadid": upload_id,
                    "upload_version": "2.0",
                },
            ),
        )
        self._expect_ok("获取上传域名", payload)
        servers = payload.get("servers")
        if isinstance(servers, list):
            for item in servers:
                if isinstance(item, dict):
                    server = str(item.get("server") or "").strip()
                    if server.startswith("https://"):
                        return server.rstrip("/")
        raw_host = str(payload.get("host") or "").strip().rstrip("/")
        if raw_host:
            return raw_host if raw_host.startswith("https://") else "https://" + raw_host
        raise ProbeError("百度网盘未返回可用的上传域名")

    def upload_file(self, local_path: Path, remote_name: str | None = None) -> dict[str, Any]:
        self.config.require(redirect=False)
        if not local_path.is_file():
            raise ProbeError(f"文件不存在：{local_path}")
        data = local_path.read_bytes()
        if not data:
            raise ProbeError("文件为空")
        if len(data) > BLOCK_SIZE * MAX_BLOCKS:
            raise ProbeError("文件超过 4GB（1024 个 4MB 分片）限制")
        safe_name = (remote_name or local_path.name).replace("/", "_").replace("\\", "_")
        remote_path = f"{self.config.root}/music/{secrets.token_hex(8)}/{safe_name}"
        self._ensure_dirs(remote_path)
        blocks = [data[i:i + BLOCK_SIZE] for i in range(0, len(data), BLOCK_SIZE)]
        md5s = [hashlib.md5(block).hexdigest() for block in blocks]
        pre = self._call(
            "预上传",
            lambda token: self._send(
                "POST",
                f"{API_BASE}/rest/2.0/xpan/file",
                token,
                params={"method": "precreate"},
                data={
                    "path": remote_path,
                    "size": str(len(data)),
                    "isdir": "0",
                    "block_list": json.dumps(md5s, separators=(",", ":")),
                    "autoinit": "1",
                    "rtype": "3",
                },
            ),
        )
        self._expect_ok("预上传", pre)
        upload_id = str(pre.get("uploadid") or "")
        if not upload_id:
            raise ProbeError("预上传未返回 uploadid")
        needed = pre.get("block_list")
        if needed is None:
            needed = list(range(len(blocks)))
        needed_indexes = [int(item) for item in needed]
        if needed_indexes:
            upload_base = self._locate_upload(remote_path, upload_id)
            for index in needed_indexes:
                block = blocks[index]
                part_payload = self._call(
                    "上传分片",
                    lambda token, i=index, part=block: self._send(
                        "POST",
                        f"{upload_base}/rest/2.0/pcs/superfile2",
                        token,
                        params={
                            "method": "upload",
                            "type": "tmpfile",
                            "path": remote_path,
                            "uploadid": upload_id,
                            "partseq": str(i),
                        },
                        files={"file": (f"part_{i}", part, "application/octet-stream")},
                        timeout=120.0,
                    ),
                )
                self._expect_ok("上传分片", part_payload)
                part_md5 = part_payload.get("md5")
                if part_md5 and str(part_md5).lower() != md5s[index]:
                    raise ProbeError(f"分片 {index} MD5 校验失败")
        created = self._call(
            "创建文件",
            lambda token: self._send(
                "POST",
                f"{API_BASE}/rest/2.0/xpan/file",
                token,
                params={"method": "create"},
                data={
                    "path": remote_path,
                    "size": str(len(data)),
                    "isdir": "0",
                    "block_list": json.dumps(md5s, separators=(",", ":")),
                    "uploadid": upload_id,
                    "rtype": "3",
                },
            ),
        )
        self._expect_ok("创建文件", created)
        return {
            "path": remote_path,
            "size": len(data),
            "blocks": len(blocks),
            "localMd5": hashlib.md5(data).hexdigest(),
        }

    def stat(self, remote_path: str, *, dlink: bool = False) -> dict[str, Any] | None:
        data: dict[str, Any] = {"target": json.dumps([remote_path], ensure_ascii=False)}
        if dlink:
            data["dlink"] = "1"
        payload = self._call(
            "查询文件",
            lambda token: self._send(
                "POST",
                f"{API_BASE}/rest/2.0/xpan/file",
                token,
                params={"method": "filemetas"},
                data=data,
            ),
        )
        if _errno(payload) in (-9, 31066):
            return None
        self._expect_ok("查询文件", payload)
        info = payload.get("info") or payload.get("list") or []
        if isinstance(info, dict):
            info = [info]
        if not info:
            return None
        item = info[0]
        if not isinstance(item, dict):
            return None
        if _errno(item) in (-9, 31066):
            return None
        self._expect_ok("查询文件", item)
        return item

    def download(self, remote_path: str, save_to: Path | None = None) -> dict[str, Any]:
        meta = self.stat(remote_path, dlink=True)
        if meta is None:
            raise ProbeError(f"远端文件不存在：{remote_path}")
        dlink = str(meta.get("dlink") or "").strip()
        if not dlink:
            raise ProbeError("文件信息未返回 dlink")
        parts = urlsplit(dlink)
        query = parse_qsl(parts.query, keep_blank_values=True)
        if not any(key == "access_token" for key, _ in query):
            query.append(("access_token", self.access_token()))
        url = urlunsplit((parts.scheme, parts.netloc, parts.path, urlencode(query), parts.fragment))
        digest = hashlib.md5()
        written = 0
        fd, tmp_name = tempfile.mkstemp(prefix="baidu-probe-")
        tmp_path = Path(tmp_name)
        try:
            with os.fdopen(fd, "wb") as handle:
                with self._http(httpx.Timeout(30.0, read=300.0)) as client:
                    with client.stream("GET", url, headers={"User-Agent": USER_AGENT}) as resp:
                        if resp.status_code >= 400:
                            raise ProbeError(f"下载失败：HTTP {resp.status_code}")
                        for chunk in resp.iter_bytes(chunk_size=1024 * 1024):
                            if chunk:
                                handle.write(chunk)
                                digest.update(chunk)
                                written += len(chunk)
            expected_size = meta.get("size")
            if expected_size is not None and int(expected_size) != written:
                raise ProbeError(f"下载大小不一致：期望 {expected_size}，实际 {written}")
            if save_to is not None:
                save_to.parent.mkdir(parents=True, exist_ok=True)
                save_to.write_bytes(tmp_path.read_bytes())
            return {"size": written, "md5": digest.hexdigest(), "savedTo": str(save_to) if save_to else None}
        finally:
            try:
                tmp_path.unlink()
            except OSError:
                pass

    def delete(self, remote_path: str) -> None:
        payload = self._call(
            "删除文件",
            lambda token: self._send(
                "POST",
                f"{API_BASE}/rest/2.0/xpan/file",
                token,
                params={"method": "filemanager", "opera": "delete"},
                data={"async": "0", "filelist": json.dumps([remote_path], ensure_ascii=False)},
            ),
        )
        self._expect_ok("删除文件", payload, allow=(-9,))

    # ---------------------------------------------------------------- concern
    def status(self) -> dict[str, Any]:
        token = self.load_token() or {}
        linked = bool(
            token.get("access_token")
            and (not token.get("app_key") or token.get("app_key") == self.config.app_key)
        )
        return {
            "configured": bool(self.config.app_key and self.config.secret_key and self.config.app_name),
            "appName": self.config.app_name or None,
            "root": f"/apps/{self.config.app_name}" if self.config.app_name else None,
            "authorized": linked,
            "expiresAt": token.get("expires_at") if linked else None,
        }

    def roundtrip(self, local_path: Path, *, keep: bool = False, save_to: Path | None = None) -> dict[str, Any]:
        uploaded = self.upload_file(local_path)
        remote_path = uploaded["path"]
        result: dict[str, Any] = {"upload": uploaded, "deleted": False}
        try:
            result["download"] = self.download(remote_path, save_to=save_to)
            if result["download"]["md5"] != uploaded["localMd5"]:
                raise ProbeError("上传下载 MD5 不一致")
            if result["download"]["size"] != uploaded["size"]:
                raise ProbeError("上传下载大小不一致")
        finally:
            if not keep:
                self.delete(remote_path)
                result["deleted"] = True
        return result


class _FakeBaidu:
    """self-test 用的最小内存假服务。"""

    def __init__(self):
        self.files: dict[str, bytes] = {}
        self.uploads: dict[str, dict[str, Any]] = {}
        self.seq = 0

    def handler(self, request: httpx.Request) -> httpx.Response:
        url = request.url
        path = url.path
        if path == "/oauth/2.0/token":
            params = dict(url.params)
            if params.get("grant_type") == "authorization_code" and params.get("code") == "probe-code":
                return httpx.Response(
                    200,
                    json={
                        "access_token": "access-1",
                        "refresh_token": "refresh-1",
                        "expires_in": 2592000,
                        "scope": "basic netdisk",
                    },
                )
            return httpx.Response(400, json={"error": "invalid_grant"})
        if path == "/xpan/oauth/refreshtoken":
            body = json.loads(request.content.decode("utf-8"))
            if body.get("refresh_token") == "refresh-1":
                return httpx.Response(
                    200,
                    json={
                        "access_token": "access-2",
                        "refresh_token": "refresh-2",
                        "expires_in": 2592000,
                        "scope": "basic netdisk",
                    },
                )
            return httpx.Response(400, json={"error": "invalid_grant"})
        if path == "/rest/2.0/pcs/file" and url.params.get("method") == "locateupload":
            return httpx.Response(200, json={"error_code": 0, "servers": [{"server": "https://upload.test"}]})
        if path == "/rest/2.0/xpan/file":
            method = url.params.get("method")
            form = _form(request)
            if method == "create":
                return self._create(form)
            if method == "precreate":
                return self._precreate(form)
            if method == "filemetas":
                return self._filemetas(form)
            if method == "filemanager":
                return self._delete(form)
        if path == "/rest/2.0/pcs/superfile2":
            return self._part(request, url.params)
        if path == "/download":
            if request.headers.get("user-agent") != USER_AGENT:
                return httpx.Response(403, json={"errno": 31326})
            if not url.params.get("access_token"):
                return httpx.Response(401, json={"errno": 31045})
            target = url.params.get("file", "")
            if target not in self.files:
                return httpx.Response(404)
            return httpx.Response(200, content=self.files[target])
        return httpx.Response(404, json={"errno": -1})

    def _create(self, form: dict[str, str]) -> httpx.Response:
        path = form.get("path", "")
        if form.get("isdir") == "1":
            return httpx.Response(200, json={"errno": 0})
        upload = self.uploads.get(form.get("uploadid", ""))
        if upload is None:
            return httpx.Response(200, json={"errno": 31355})
        data = b"".join(upload["parts"][i] for i in range(len(upload["md5s"])))
        if len(data) != int(form.get("size", "0")):
            return httpx.Response(200, json={"errno": 31365})
        self.files[path] = data
        return httpx.Response(200, json={"errno": 0})

    def _precreate(self, form: dict[str, str]) -> httpx.Response:
        self.seq += 1
        upload_id = f"up-{self.seq}"
        block_list = json.loads(form.get("block_list", "[]"))
        self.uploads[upload_id] = {
            "path": form.get("path", ""),
            "md5s": block_list,
            "parts": {},
        }
        return httpx.Response(
            200,
            json={"errno": 0, "uploadid": upload_id, "block_list": list(range(len(block_list)))},
        )

    def _part(self, request: httpx.Request, params: httpx.QueryParams) -> httpx.Response:
        upload = self.uploads.get(params.get("uploadid", ""))
        if upload is None:
            return httpx.Response(200, json={"errno": 31355})
        data = _multipart_file(request)
        index = int(params.get("partseq", "0"))
        digest = hashlib.md5(data).hexdigest()
        if digest != upload["md5s"][index]:
            return httpx.Response(200, json={"errno": 31363})
        upload["parts"][index] = data
        return httpx.Response(200, json={"md5": digest})

    def _filemetas(self, form: dict[str, str]) -> httpx.Response:
        info = []
        for target in json.loads(form.get("target", "[]")):
            if target in self.files:
                item: dict[str, Any] = {"errno": 0, "size": len(self.files[target])}
                if form.get("dlink") == "1":
                    query = urlencode({"file": target, "sign": "abc"})
                    item["dlink"] = f"https://download.test/download?{query}"
                info.append(item)
            else:
                info.append({"errno": -9})
        return httpx.Response(200, json={"errno": 0, "info": info})

    def _delete(self, form: dict[str, str]) -> httpx.Response:
        for target in json.loads(form.get("filelist", "[]")):
            self.files.pop(target, None)
        return httpx.Response(200, json={"errno": 0, "info": []})


def _form(request: httpx.Request) -> dict[str, str]:
    if "application/x-www-form-urlencoded" not in request.headers.get("content-type", ""):
        return {}
    parsed = parse_qs(request.content.decode("utf-8"), keep_blank_values=True)
    return {key: values[-1] for key, values in parsed.items()}


def _multipart_file(request: httpx.Request) -> bytes:
    content_type = request.headers.get("content-type", "")
    marker = "boundary="
    start = content_type.find(marker)
    if start < 0:
        return b""
    boundary = content_type[start + len(marker):].split(";", 1)[0].strip().strip('"').encode()
    for part in request.read().split(b"--" + boundary):
        if b'name="file"' in part:
            index = part.find(b"\r\n\r\n")
            if index >= 0:
                content = part[index + 4:]
                return content[:-2] if content.endswith(b"\r\n") else content
    return b""


def _self_test() -> int:
    fake = _FakeBaidu()
    with tempfile.TemporaryDirectory() as tmp:
        config = Config(
            app_key="probe-key",
            secret_key="probe-secret",
            app_name="probe-app",
            redirect_uri="http://localhost/callback",
            token_file=Path(tmp) / "token.json",
        )
        client = ProbeClient(config, transport=httpx.MockTransport(fake.handler))
        assert "response_type=code" in client.auth_url()
        client.exchange_code("probe-code")
        sample = Path(tmp) / "sample.mp3"
        payload = b"ID3" + b"0123456789abcdef" * 300_000
        sample.write_bytes(payload)
        result = client.roundtrip(sample)
        assert result["upload"]["path"].startswith("/apps/probe-app/music/")
        assert result["download"]["md5"] == result["upload"]["localMd5"]
        assert result["download"]["size"] == len(payload)
        assert result["deleted"] is True
        assert not fake.files
        print("self-test ok:", json.dumps(result, ensure_ascii=False))
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="百度网盘音乐存储最小化验证脚本")
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("self-test", help="用内存假服务验证完整链路（无需凭证）")
    sub.add_parser("status", help="查看当前配置与授权状态")
    sub.add_parser("auth-url", help="打印百度 OAuth 授权地址")
    exchange = sub.add_parser("exchange-code", help="用授权码换取并保存令牌")
    exchange.add_argument("--code", required=True)
    upload = sub.add_parser("upload", help="上传一个音频文件到 /apps/<应用>/music/ 下")
    upload.add_argument("--file", required=True)
    upload.add_argument("--name")
    verify = sub.add_parser("verify", help="通过 dlink 下载并校验远端文件")
    verify.add_argument("--path", required=True)
    verify.add_argument("--save", help="可选：保存下载文件到指定路径")
    verify.add_argument("--expect-md5")
    delete = sub.add_parser("delete", help="删除远端文件")
    delete.add_argument("--path", required=True)
    roundtrip = sub.add_parser("roundtrip", help="上传 + 下载校验 + 删除（默认删除）")
    roundtrip.add_argument("--file", required=True)
    roundtrip.add_argument("--keep", action="store_true")
    roundtrip.add_argument("--save", help="可选：保存下载文件到指定路径")
    args = parser.parse_args(argv)

    if args.command == "self-test":
        return _self_test()

    config = Config.from_env()
    client = ProbeClient(config)
    try:
        if args.command == "status":
            print(json.dumps(client.status(), ensure_ascii=False, indent=2))
            return 0
        if args.command == "auth-url":
            print(client.auth_url())
            print("在浏览器打开该地址完成授权，从回调地址的 query 中复制 code 参数。", file=os.sys.stderr)
            return 0
        if args.command == "exchange-code":
            token = client.exchange_code(args.code)
            print(json.dumps({"authorized": True, "expiresAt": token.get("expires_at")}, ensure_ascii=False))
            return 0
        if args.command == "upload":
            result = client.upload_file(Path(args.file), args.name)
            print(json.dumps(result, ensure_ascii=False, indent=2))
            return 0
        if args.command == "verify":
            result = client.download(args.path, Path(args.save) if args.save else None)
            if args.expect_md5 and result["md5"].lower() != args.expect_md5.lower():
                print(json.dumps(result, ensure_ascii=False, indent=2))
                print("MD5 不一致", file=os.sys.stderr)
                return 1
            print(json.dumps(result, ensure_ascii=False, indent=2))
            return 0
        if args.command == "delete":
            client.delete(args.path)
            print(json.dumps({"deleted": True, "path": args.path}, ensure_ascii=False))
            return 0
        if args.command == "roundtrip":
            result = client.roundtrip(
                Path(args.file),
                keep=args.keep,
                save_to=Path(args.save) if args.save else None,
            )
            print(json.dumps(result, ensure_ascii=False, indent=2))
            return 0
    except ProbeError as exc:
        print(f"失败：{exc}", file=os.sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
