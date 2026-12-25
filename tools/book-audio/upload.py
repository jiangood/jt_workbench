"""上传听书音频目录到百度网盘 `.db/书籍/audio/<书名>/`。

默认读取客户端本地应用数据目录里的 baidu-config.json 与 baidu-token.json，
也可以通过环境变量 BAIDU_APP_KEY / BAIDU_SECRET_KEY / BAIDU_APP_NAME / BAIDU_ACCESS_TOKEN /
BAIDU_REFRESH_TOKEN 或 --config-dir 指定。
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
import time
import urllib.parse
import urllib.request
import uuid
from pathlib import Path
from typing import Any

API_BASE = "https://pan.baidu.com"
PCS_BASE = "https://d.pcs.baidu.com"
UPLOAD_BLOCK_SIZE = 4 * 1024 * 1024
USER_AGENT = "pan.baidu.com"


def _app_data_dirs() -> list[Path]:
    dirs: list[Path] = []
    env_dir = os.environ.get("BAIDU_CONFIG_DIR", "").strip()
    if env_dir:
        dirs.append(Path(env_dir).expanduser())
    appdata = os.environ.get("APPDATA")
    if appdata:
        dirs.append(Path(appdata) / "com.jt.workbench")
        dirs.append(Path(appdata) / "jt-workbench")
    xdg = os.environ.get("XDG_CONFIG_HOME")
    if xdg:
        dirs.append(Path(xdg) / "com.jt.workbench")
    home = Path.home()
    dirs.append(home / ".config" / "com.jt.workbench")
    dirs.append(home / "Library" / "Application Support" / "com.jt.workbench")
    return dirs


def _read_json(path: Path) -> dict[str, Any] | None:
    if not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except Exception:
        return None


def _write_json_private(path: Path, data: dict[str, Any]) -> None:
    try:
        tmp = path.with_suffix(path.suffix + ".tmp")
        tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        tmp.replace(path)
    except Exception:
        pass


def resolve_credentials(config_dir: str = "") -> tuple[str, str, str, str, str, Path | None]:
    """返回 (app_key, secret_key, app_name, access_token, refresh_token, token_path)"""
    dirs = [Path(config_dir).expanduser()] if config_dir else _app_data_dirs()
    config: dict[str, Any] | None = None
    token: dict[str, Any] | None = None
    token_path: Path | None = None
    for folder in dirs:
        if config is None:
            config = _read_json(folder / "baidu-config.json")
        candidate = folder / "baidu-token.json"
        if token is None and candidate.is_file():
            token = _read_json(candidate)
            token_path = candidate
        if config is not None and token is not None:
            break
    config = config or {}
    token = token or {}
    app_key = str(os.environ.get("BAIDU_APP_KEY") or config.get("appKey") or config.get("app_key") or "").strip()
    secret_key = str(os.environ.get("BAIDU_SECRET_KEY") or config.get("secretKey") or config.get("secret_key") or "").strip()
    app_name = str(os.environ.get("BAIDU_APP_NAME") or config.get("appName") or config.get("app_name") or "个人工作台").strip().strip("/")
    access = str(os.environ.get("BAIDU_ACCESS_TOKEN") or token.get("accessToken") or token.get("access_token") or "").strip()
    refresh = str(os.environ.get("BAIDU_REFRESH_TOKEN") or token.get("refreshToken") or token.get("refresh_token") or "").strip()
    if not app_key or not secret_key:
        raise RuntimeError("缺少百度 AppKey/SecretKey：请先在客户端完成百度网盘配置，或设置环境变量 BAIDU_APP_KEY / BAIDU_SECRET_KEY")
    if not access and not refresh:
        raise RuntimeError("缺少百度网盘授权令牌：请先在客户端完成百度 OAuth 授权，或设置 BAIDU_ACCESS_TOKEN / BAIDU_REFRESH_TOKEN")
    return app_key, secret_key, app_name, access, refresh, token_path


def refresh_access_token(app_key: str, secret_key: str, refresh_token: str) -> dict[str, Any]:
    data = urllib.parse.urlencode({
        "grant_type": "refresh_token",
        "refresh_token": refresh_token,
        "client_id": app_key,
        "client_secret": secret_key,
    }).encode("utf-8")
    req = urllib.request.Request(
        "https://openapi.baidu.com/oauth/2.0/token",
        data=data,
        headers={"User-Agent": USER_AGENT, "Content-Type": "application/x-www-form-urlencoded"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        payload = json.loads(resp.read().decode("utf-8"))
    if "access_token" not in payload:
        raise RuntimeError(f"刷新百度令牌失败：{payload}")
    return payload


def _request_json(url: str, *, data: bytes | None = None, headers: dict[str, str] | None = None, method: str | None = None) -> dict[str, Any]:
    req = urllib.request.Request(
        url,
        data=data,
        headers={"User-Agent": USER_AGENT, **(headers or {})},
        method=method,
    )
    with urllib.request.urlopen(req, timeout=120) as resp:
        raw = resp.read().decode("utf-8", errors="replace")
    try:
        payload = json.loads(raw)
    except Exception as exc:
        raise RuntimeError(f"百度接口返回非 JSON：{raw[:200]}") from exc
    return payload if isinstance(payload, dict) else {"value": payload}


class BaiduUploader:
    def __init__(self, config_dir: str = "") -> None:
        self.app_key, self.secret_key, self.app_name, self.access_token, self.refresh_token, self.token_path = resolve_credentials(config_dir)
        self._maybe_refresh()
        self.ensured_dirs: set[str] = set()

    def _maybe_refresh(self, force: bool = False) -> None:
        expires_at = 0.0
        if self.token_path is not None:
            token = _read_json(self.token_path) or {}
            try:
                expires_at = float(token.get("expiresAt") or token.get("expires_at") or 0)
            except Exception:
                expires_at = 0.0
        if not force and self.access_token and (expires_at <= 0 or expires_at > time.time() + 60):
            return
        if not self.refresh_token:
            if self.access_token:
                return
            raise RuntimeError("百度网盘 access_token 已过期且没有 refresh_token，请在客户端重新授权")
        payload = refresh_access_token(self.app_key, self.secret_key, self.refresh_token)
        self.access_token = str(payload.get("access_token") or "").strip()
        if payload.get("refresh_token"):
            self.refresh_token = str(payload["refresh_token"]).strip()
        if self.token_path is not None:
            token = _read_json(self.token_path) or {}
            if "accessToken" in token or "access_token" not in token:
                token["accessToken"] = self.access_token
                token["refreshToken"] = self.refresh_token
                token["expiresAt"] = time.time() + float(payload.get("expires_in") or 2592000)
            else:
                token["access_token"] = self.access_token
                token["refresh_token"] = self.refresh_token
                token["expires_at"] = time.time() + float(payload.get("expires_in") or 2592000)
            _write_json_private(self.token_path, token)

    def _form(self, url: str, params: dict[str, str], form: dict[str, str], *, retry: bool = True) -> dict[str, Any]:
        query = urllib.parse.urlencode({**params, "access_token": self.access_token})
        body = urllib.parse.urlencode(form).encode("utf-8")
        payload = _request_json(
            f"{url}?{query}",
            data=body,
            headers={"Content-Type": "application/x-www-form-urlencoded"},
            method="POST",
        )
        if retry and self._is_auth_failure(payload):
            self._maybe_refresh(force=True)
            return self._form(url, params, form, retry=False)
        return payload

    def _get(self, url: str, params: dict[str, str], *, retry: bool = True) -> dict[str, Any]:
        query = urllib.parse.urlencode({**params, "access_token": self.access_token})
        payload = _request_json(f"{url}?{query}", method="GET")
        if retry and self._is_auth_failure(payload):
            self._maybe_refresh(force=True)
            return self._get(url, params, retry=False)
        return payload

    @staticmethod
    def _is_auth_failure(payload: dict[str, Any]) -> bool:
        if payload.get("error_code") in (110, 111, -6):
            return True
        if payload.get("errno") in (110, 111, -6):
            return True
        message = str(payload.get("error_msg") or payload.get("error") or "").lower()
        return "token" in message or "expired" in message or "invalid" in message and "auth" in message

    @staticmethod
    def _check(what: str, payload: dict[str, Any], allow: tuple[int, ...] = (0,)) -> None:
        errno = payload.get("errno", 0)
        if errno not in allow:
            raise RuntimeError(f"百度网盘{what}失败：errno={errno} msg={payload.get('error_msg') or payload.get('error') or payload}")
        if payload.get("error_code") not in (None, 0):
            raise RuntimeError(f"百度网盘{what}失败：{payload}")

    def _remote_path(self, rel: str) -> str:
        return f"/apps/{self.app_name}/{rel.lstrip('/')}"

    def _ensure_dir(self, remote_dir: str) -> None:
        if remote_dir in self.ensured_dirs:
            return
        root = f"/apps/{self.app_name}"
        if not remote_dir.startswith(root):
            return
        relative = remote_dir[len(root):].strip("/")
        if not relative:
            self.ensured_dirs.add(root)
            return
        current = root
        for part in relative.split("/"):
            if not part:
                continue
            current = f"{current}/{part}"
            if current in self.ensured_dirs:
                continue
            payload = self._form(
                f"{API_BASE}/rest/2.0/xpan/file",
                {"method": "create"},
                {"path": current, "size": "0", "isdir": "1", "rtype": "3"},
            )
            if payload.get("errno") not in (0, -8):
                self._check("创建目录", payload, allow=(0, -8))
            self.ensured_dirs.add(current)

    def upload_file(self, local_path: Path, rel: str) -> None:
        remote = self._remote_path(rel)
        self._ensure_dir(remote.rsplit("/", 1)[0])
        size = local_path.stat().st_size
        md5s: list[str] = []
        blocks: list[bytes] = []
        with local_path.open("rb") as fh:
            while True:
                chunk = fh.read(UPLOAD_BLOCK_SIZE)
                if not chunk:
                    break
                blocks.append(chunk)
                md5s.append(hashlib.md5(chunk).hexdigest())
        block_list = json.dumps(md5s, separators=(",", ":"))
        pre = self._form(
            f"{API_BASE}/rest/2.0/xpan/file",
            {"method": "precreate"},
            {
                "path": remote,
                "size": str(size),
                "isdir": "0",
                "block_list": block_list,
                "autoinit": "1",
                "rtype": "3",
            },
        )
        self._check("预上传", pre)
        upload_id = str(pre.get("uploadid") or "").strip()
        if not upload_id:
            raise RuntimeError(f"百度网盘预上传未返回 uploadid：{pre}")
        needed_raw = pre.get("block_list") or []
        needed = [int(item) for item in needed_raw if isinstance(item, (int, float))]
        if not needed and blocks:
            needed = list(range(len(blocks)))
        upload_base = PCS_BASE
        if needed:
            locate = self._get(
                f"{PCS_BASE}/rest/2.0/pcs/file",
                {
                    "method": "locateupload",
                    "appid": "250528",
                    "path": remote,
                    "uploadid": upload_id,
                    "upload_version": "2.0",
                },
            )
            self._check("获取上传域名", locate)
            servers = locate.get("servers") or []
            if isinstance(servers, list):
                for item in servers:
                    server = str((item or {}).get("server") or "").strip().rstrip("/")
                    if server.startswith("https://"):
                        upload_base = server
                        break
        for index in needed:
            if index < 0 or index >= len(blocks):
                raise RuntimeError("百度网盘预上传返回的分片序号异常")
            block = blocks[index]
            boundary = f"----jtbookaudio{uuid.uuid4().hex}"
            head = (
                f"--{boundary}\r\n"
                f'Content-Disposition: form-data; name="file"; filename="part_{index}"\r\n'
                "Content-Type: application/octet-stream\r\n\r\n"
            ).encode("utf-8")
            tail = f"\r\n--{boundary}--\r\n".encode("utf-8")
            body = head + block + tail
            query = urllib.parse.urlencode({
                "method": "upload",
                "type": "tmpfile",
                "path": remote,
                "uploadid": upload_id,
                "partseq": str(index),
                "access_token": self.access_token,
            })
            payload = _request_json(
                f"{upload_base}/rest/2.0/pcs/superfile2?{query}",
                data=body,
                headers={"Content-Type": f"multipart/form-data; boundary={boundary}"},
                method="POST",
            )
            if self._is_auth_failure(payload):
                self._maybe_refresh(force=True)
                raise RuntimeError("百度网盘上传分片授权失效，请重试")
            self._check("上传分片", payload)
            actual_md5 = str(payload.get("md5") or "").strip()
            if actual_md5 and actual_md5.lower() != md5s[index]:
                raise RuntimeError("百度网盘分片校验失败")
        create = self._form(
            f"{API_BASE}/rest/2.0/xpan/file",
            {"method": "create"},
            {
                "path": remote,
                "size": str(size),
                "isdir": "0",
                "block_list": block_list,
                "uploadid": upload_id,
                "rtype": "3",
            },
        )
        self._check("创建文件", create)
        print(f"[upload] {rel} ({size} bytes)", flush=True)

    def upload_directory(self, local_dir: Path) -> None:
        files = [p for p in local_dir.rglob("*") if p.is_file() and not p.name.endswith(".tmp")]
        files.sort(key=lambda p: (p.name == "manifest.json", str(p)))
        for path in files:
            rel = path.relative_to(local_dir).as_posix()
            self.upload_file(path, f".db/书籍/audio/{local_dir.name}/{rel}")
        print(f"[upload] 完成：.db/书籍/audio/{local_dir.name}/", flush=True)


def upload_directory(local_dir: Path, book_name: str = "", config_dir: str = "") -> None:
    local_dir = Path(local_dir).expanduser().resolve()
    if book_name and local_dir.name != book_name:
        target_dir = local_dir.parent / book_name
        if target_dir != local_dir:
            # manifest 输出目录通常已经是 <书名>/；若传入根目录则定位到 <书名>/
            if (target_dir / "manifest.json").is_file():
                local_dir = target_dir
    if not (local_dir / "manifest.json").is_file():
        raise RuntimeError(f"目录缺少 manifest.json：{local_dir}")
    BaiduUploader(config_dir).upload_directory(local_dir)


def main() -> None:
    parser = argparse.ArgumentParser(description="上传听书音频目录到百度网盘 .db/书籍/audio/<书名>/")
    parser.add_argument("--local-dir", required=True, help="包含 manifest.json 的书籍音频目录（其目录名作为书名）")
    parser.add_argument("--book-name", default="", help="网盘目录使用的书名（默认取目录名）")
    parser.add_argument("--config-dir", default="", help="客户端应用数据目录（含 baidu-config.json / baidu-token.json）")
    args = parser.parse_args()
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass
    upload_directory(Path(args.local_dir), book_name=args.book_name, config_dir=args.config_dir)


if __name__ == "__main__":
    main()
