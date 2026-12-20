from __future__ import annotations

import hashlib
import io
import json
import os
import shutil
import threading
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, BinaryIO, Callable
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

import httpx

from open_admin import BusinessException
from jt_workbench.services.storage_config import clear_baidu_token, load_baidu_token, load_token_error, save_baidu_token

AUTH_BASE = "https://openapi.baidu.com"
API_BASE = "https://pan.baidu.com"
PCS_BASE = "https://d.pcs.baidu.com"
OAUTH_SCOPE = "basic,netdisk"
USER_AGENT = "pan.baidu.com"
UPLOAD_BLOCK_SIZE = 4 * 1024 * 1024
MAX_UPLOAD_BLOCKS = 1024
TOKEN_REFRESH_MARGIN_SECONDS = 300
TOKEN_ERROR_CODES = {20016, 31045, -6}
UNAUTHORIZED_ERROR_CODES = {20017, 110, 111}
NOT_FOUND_ERROR_CODES = {-9, 12, 31066}

# 测试可通过设置该 transport 拦截所有发往百度网盘的请求
_HTTP_TRANSPORT: httpx.BaseTransport | None = None

_token_lock = threading.RLock()
_cache_lock = threading.RLock()
_locks_guard = threading.Lock()
_file_locks: dict[str, threading.Lock] = {}
_dir_lock = threading.Lock()
_ensured_dirs: set[str] = set()


class _TokenRefreshNeeded(Exception):
    pass


class DownloadStream:
    """百度网盘 dlink 的流式响应句柄，供范围读取/在线播放使用，不落本地缓存。"""

    def __init__(
        self,
        *,
        client: httpx.Client,
        context: object,
        response: httpx.Response,
        start_offset: int = 0,
    ):
        self._client = client
        self._context = context
        self._response = response
        self._closed = False
        self.status_code = response.status_code
        self.start_offset = max(0, int(start_offset or 0))

    def iter_chunks(self, chunk_size: int = 64 * 1024):
        try:
            for chunk in self._response.iter_bytes(chunk_size=chunk_size):
                if chunk:
                    yield chunk
        finally:
            self.close()

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        try:
            self._context.__exit__(None, None, None)
        except Exception:
            try:
                self._response.close()
            except Exception:
                pass
        try:
            self._client.close()
        except Exception:
            pass


@dataclass(frozen=True)
class BaiduConfig:
    app_key: str
    secret_key: str
    app_name: str
    redirect_uri: str
    cache_dir: Path
    cache_max_mb: int

    @property
    def root_path(self) -> str:
        return "/apps/" + self.app_name.strip("/")

    @property
    def configured(self) -> bool:
        return not self.missing()

    def missing(self, *, redirect: bool = False) -> list[str]:
        missing: list[str] = []
        if not self.app_key:
            missing.append("百度 AppKey")
        if not self.secret_key:
            missing.append("百度 SecretKey")
        if not self.app_name:
            missing.append("百度产品名称")
        if redirect and not self.redirect_uri:
            missing.append("授权回调地址")
        return missing

    def require(self, *, redirect: bool = False) -> None:
        missing = self.missing(redirect=redirect)
        if missing:
            raise BusinessException("百度网盘存储未配置，请在「系统管理 → 系统参数 → 存储设置」填写：" + "、".join(missing))

    @classmethod
    def from_env(cls, settings) -> "BaiduConfig":
        from jt_workbench.services.storage_config import load_runtime_storage_config

        runtime = load_runtime_storage_config(settings)
        data_dir = Path(settings.data_dir)
        cache_dir = Path(runtime.baidu_cache_dir) if runtime.baidu_cache_dir else data_dir / "baidu-cache"
        return cls(
            app_key=runtime.baidu_app_key,
            secret_key=runtime.baidu_secret_key,
            app_name=runtime.baidu_app_name.strip("/"),
            redirect_uri=runtime.baidu_redirect_uri,
            cache_dir=cache_dir,
            cache_max_mb=runtime.baidu_cache_max_mb,
        )


def _normalize_object_name(object_name: str) -> str:
    name = str(object_name or "").strip()
    if name.startswith("baidu:"):
        name = name[len("baidu:"):]
    if not name:
        raise BusinessException("对象名称不能为空")
    if "\\" in name or "\x00" in name:
        raise BusinessException("非法文件路径")
    name = name.lstrip("/")
    parts = name.split("/")
    if not name or any(part in ("", ".", "..") for part in parts):
        raise BusinessException("非法文件路径")
    return name


def _errno_of(payload: Any) -> int | None:
    if not isinstance(payload, dict):
        return None
    for key in ("errno", "error_code"):
        value = payload.get(key)
        if value is not None:
            try:
                return int(value)
            except (TypeError, ValueError):
                return None
    return None


def _oauth_error_of(payload: Any) -> str | None:
    if isinstance(payload, dict) and payload.get("error"):
        return str(payload.get("error_description") or payload.get("error"))
    return None


def _is_token_failure(status: int, payload: Any) -> bool:
    if status == 401:
        return True
    if _errno_of(payload) in TOKEN_ERROR_CODES:
        return True
    oauth_error = _oauth_error_of(payload) or ""
    return oauth_error in {"invalid_token", "expired_token", "invalid_grant"}


def _is_unauthorized(payload: Any) -> bool:
    if _errno_of(payload) in UNAUTHORIZED_ERROR_CODES:
        return True
    oauth_error = _oauth_error_of(payload) or ""
    return oauth_error in {"invalid_token", "expired_token", "invalid_grant"}


def _append_query_param(url: str, key: str, value: str) -> str:
    parts = urlsplit(url)
    query = parse_qsl(parts.query, keep_blank_values=True)
    if not any(k == key for k, _ in query):
        query.append((key, value))
    return urlunsplit((parts.scheme, parts.netloc, parts.path, urlencode(query), parts.fragment))


def _iso_time(timestamp: float | None) -> str | None:
    if timestamp is None:
        return None
    try:
        return datetime.fromtimestamp(float(timestamp), tz=timezone.utc).astimezone().isoformat(timespec="seconds")
    except (TypeError, ValueError, OSError):
        return None


def _file_lock_for(key: str) -> threading.Lock:
    with _locks_guard:
        lock = _file_locks.get(key)
        if lock is None:
            lock = threading.Lock()
            _file_locks[key] = lock
        return lock


class BaiduBackend:
    def __init__(self, settings):
        self.settings = settings
        self.cfg = BaiduConfig.from_env(settings)

    # ------------------------------------------------------------------ HTTP / token
    def _client(self, timeout: float | httpx.Timeout = 30.0) -> httpx.Client:
        return httpx.Client(
            timeout=timeout,
            transport=_HTTP_TRANSPORT,
            follow_redirects=True,
            headers={"User-Agent": USER_AGENT},
        )

    def _load_token(self) -> dict[str, Any] | None:
        return load_baidu_token(self.settings)

    def _write_token(self, data: dict[str, Any]) -> None:
        save_baidu_token(self.settings, data)

    def _build_token_data(self, payload: dict[str, Any], previous: dict[str, Any] | None = None) -> dict[str, Any]:
        now = time.time()
        try:
            expires_in = int(payload.get("expires_in") or 2592000)
        except (TypeError, ValueError):
            expires_in = 2592000
        refresh_token = payload.get("refresh_token") or (previous or {}).get("refresh_token")
        data: dict[str, Any] = {
            "app_key": self.cfg.app_key,
            "access_token": str(payload.get("access_token") or ""),
            "refresh_token": str(refresh_token) if refresh_token else None,
            "expires_at": now + expires_in,
            "scope": payload.get("scope") or (previous or {}).get("scope"),
            "updated_at": now,
            "revoked": False,
        }
        if payload.get("authorized_paths") is not None:
            data["authorized_paths"] = payload.get("authorized_paths")
        elif previous and previous.get("authorized_paths") is not None:
            data["authorized_paths"] = previous.get("authorized_paths")
        return data

    def _invalidate_token(self, reason: str) -> None:
        clear_baidu_token(self.settings, reason)

    def exchange_code(self, code: str) -> None:
        self.cfg.require(redirect=True)
        params = {
            "grant_type": "authorization_code",
            "code": code,
            "client_id": self.cfg.app_key,
            "client_secret": self.cfg.secret_key,
            "redirect_uri": self.cfg.redirect_uri,
        }
        try:
            with self._client(30.0) as client:
                resp = client.get(f"{AUTH_BASE}/oauth/2.0/token", params=params)
        except httpx.HTTPError as exc:
            raise BusinessException("百度网盘授权失败：网络错误") from exc
        try:
            payload = resp.json()
        except Exception:
            payload = {}
        if resp.status_code >= 400 or not isinstance(payload, dict) or not payload.get("access_token"):
            desc = _oauth_error_of(payload) or f"HTTP {resp.status_code}"
            raise BusinessException("百度网盘授权失败：" + desc)
        with _token_lock:
            self._write_token(self._build_token_data(payload))

    def _refresh_token_locked(self, token: dict[str, Any]) -> dict[str, Any]:
        refresh_token = str(token.get("refresh_token") or "").strip()
        if not refresh_token:
            self._invalidate_token("缺少 refresh_token")
            raise BusinessException("百度网盘授权已过期，请在「存储设置」中重新授权")
        payload: Any = {}
        status = 0
        try:
            with self._client(30.0) as client:
                resp = client.post(
                    f"{API_BASE}/xpan/oauth/refreshtoken",
                    json={
                        "client_id": self.cfg.app_key,
                        "client_secret": self.cfg.secret_key,
                        "refresh_token": refresh_token,
                    },
                )
                if resp.status_code in (404, 405):
                    resp = client.get(
                        f"{AUTH_BASE}/oauth/2.0/token",
                        params={
                            "grant_type": "refresh_token",
                            "refresh_token": refresh_token,
                            "client_id": self.cfg.app_key,
                            "client_secret": self.cfg.secret_key,
                        },
                    )
                status = resp.status_code
                try:
                    payload = resp.json()
                except Exception:
                    payload = {}
        except httpx.HTTPError as exc:
            raise BusinessException("百度网盘授权刷新失败：网络错误") from exc
        if status >= 400 or not isinstance(payload, dict) or not payload.get("access_token"):
            self._invalidate_token("刷新授权失败")
            raise BusinessException("百度网盘授权刷新失败，请在「存储设置」中重新授权")
        data = self._build_token_data(payload, previous=token)
        self._write_token(data)
        return data

    def access_token(self, force_refresh: bool = False) -> str:
        self.cfg.require()
        with _token_lock:
            token = self._load_token()
            if token is None or token.get("revoked"):
                raise BusinessException("百度网盘尚未授权，请在「系统管理 → 存储设置」中点击「前往百度授权」")
            if not token.get("access_token") and not token.get("refresh_token"):
                raise BusinessException("百度网盘尚未授权，请在「系统管理 → 存储设置」中点击「前往百度授权」")
            if token.get("app_key") and token.get("app_key") != self.cfg.app_key:
                raise BusinessException("百度网盘授权与应用凭证不匹配，请重新授权")
            if force_refresh:
                token = self._refresh_token_locked(token)
            else:
                try:
                    expires_at = float(token.get("expires_at") or 0)
                except (TypeError, ValueError):
                    expires_at = 0
                if not token.get("access_token") or expires_at <= time.time() + TOKEN_REFRESH_MARGIN_SECONDS:
                    token = self._refresh_token_locked(token)
            return str(token["access_token"])

    def authorization_url(self, state: str) -> str:
        self.cfg.require(redirect=True)
        params = {
            "response_type": "code",
            "client_id": self.cfg.app_key,
            "redirect_uri": self.cfg.redirect_uri,
            "scope": OAUTH_SCOPE,
            "state": state,
        }
        return f"{AUTH_BASE}/oauth/2.0/authorize?{urlencode(params)}"

    # ------------------------------------------------------------------ API low level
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
            with self._client(timeout) as client:
                resp = client.request(method, url, params=query, data=data, files=files)
        except httpx.HTTPError as exc:
            raise BusinessException("百度网盘网络请求失败") from exc
        try:
            payload = resp.json()
        except Exception:
            payload = {}
        return resp.status_code, payload

    def _api_call(self, what: str, send: Callable[[str], tuple[int, Any]]) -> dict[str, Any]:
        token = self.access_token()
        status, payload = send(token)
        if _is_token_failure(status, payload):
            token = self.access_token(force_refresh=True)
            status, payload = send(token)
        if _is_unauthorized(payload) or _is_token_failure(status, payload):
            raise BusinessException("百度网盘授权已失效，请在「存储设置」中重新授权")
        if not isinstance(payload, dict):
            payload = {}
        if status >= 400 and _errno_of(payload) is None and not _oauth_error_of(payload):
            raise BusinessException(f"百度网盘{what}失败：HTTP {status}")
        return payload

    def _raise_api_error(self, what: str, payload: Any) -> None:
        errno = _errno_of(payload)
        message = ""
        if isinstance(payload, dict):
            message = str(
                payload.get("errmsg")
                or payload.get("show_msg")
                or payload.get("error_msg")
                or _oauth_error_of(payload)
                or ""
            )
        if errno is not None:
            raise BusinessException(f"百度网盘{what}失败（错误码 {errno}）" + (f"：{message}" if message else ""))
        raise BusinessException(f"百度网盘{what}失败" + (f"：{message}" if message else ""))

    def _expect_ok(self, what: str, payload: Any, *, allow: tuple[int, ...] = ()) -> None:
        errno = _errno_of(payload)
        if errno in (0, None) or errno in allow:
            return
        self._raise_api_error(what, payload)

    # ------------------------------------------------------------------ path / cache
    def _remote_path(self, object_name: str) -> str:
        name = _normalize_object_name(object_name)
        path = f"{self.cfg.root_path}/{name}"
        token = self._load_token() or {}
        allowed = token.get("authorized_paths")
        if isinstance(allowed, list) and allowed:
            ok = False
            for prefix in allowed:
                if not isinstance(prefix, str) or not prefix.startswith("/"):
                    continue
                base = prefix.rstrip("/")
                if base == "" or path == base or path.startswith(base + "/"):
                    ok = True
                    break
            if not ok:
                raise BusinessException("百度网盘目标路径不在已授权目录范围内")
        return path

    def cache_path(self, object_name: str) -> Path:
        name = _normalize_object_name(object_name)
        root = self.cfg.cache_dir.resolve()
        path = (root / name).resolve()
        if path != root and not str(path).startswith(str(root) + os.sep):
            raise BusinessException("非法文件路径")
        return path

    def _store_cache(self, object_name: str, data: bytes) -> Path:
        path = self.cache_path(object_name)
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_name(path.name + f".{os.getpid()}.{threading.get_ident()}.tmp")
        try:
            tmp.write_bytes(data)
            os.replace(tmp, path)
        finally:
            try:
                if tmp.exists():
                    tmp.unlink()
            except OSError:
                pass
        self._evict_cache(keep=path)
        return path

    def _store_cache_file(self, object_name: str, source: Path) -> Path:
        path = self.cache_path(object_name)
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_name(path.name + f".{os.getpid()}.{threading.get_ident()}.tmp")
        try:
            shutil.copyfile(source, tmp)
            os.replace(tmp, path)
        finally:
            try:
                if tmp.exists():
                    tmp.unlink()
            except OSError:
                pass
        self._evict_cache(keep=path)
        return path

    def remove_cached(self, object_name: str) -> None:
        try:
            path = self.cache_path(object_name)
        except BusinessException:
            return
        try:
            if path.is_file():
                path.unlink()
        except OSError:
            pass

    def _evict_cache(self, keep: Path | None = None) -> None:
        if self.cfg.cache_max_mb <= 0:
            return
        root = self.cfg.cache_dir
        if not root.is_dir():
            return
        limit = self.cfg.cache_max_mb * 1024 * 1024
        try:
            with _cache_lock:
                files: list[tuple[float, int, Path]] = []
                total = 0
                for item in root.rglob("*"):
                    if not item.is_file() or item.name.endswith(".tmp"):
                        continue
                    try:
                        stat = item.stat()
                    except OSError:
                        continue
                    files.append((stat.st_mtime, stat.st_size, item))
                    total += stat.st_size
                if total <= limit:
                    return
                files.sort(key=lambda entry: entry[0])
                keep_resolved = keep.resolve() if keep is not None else None
                for _mtime, size, item in files:
                    if total <= limit:
                        break
                    if keep_resolved is not None and item.resolve() == keep_resolved:
                        continue
                    try:
                        item.unlink()
                        total -= size
                    except OSError:
                        continue
        except OSError:
            pass

    def cache_stats(self) -> dict[str, Any]:
        root = self.cfg.cache_dir
        count = 0
        total = 0
        if root.is_dir():
            for item in root.rglob("*"):
                if not item.is_file() or item.name.endswith(".tmp"):
                    continue
                try:
                    total += item.stat().st_size
                    count += 1
                except OSError:
                    continue
        return {
            "dir": str(root),
            "maxMb": self.cfg.cache_max_mb,
            "files": count,
            "sizeBytes": total,
        }

    # ------------------------------------------------------------------ upload
    def _forget_ensured(self, remote_path: str) -> None:
        path = str(remote_path or "").rstrip("/")
        if not path:
            return
        prefix = path + "/"
        key_prefix = f"{self.cfg.app_key}:"
        with _dir_lock:
            for key in [k for k in _ensured_dirs if k.startswith(key_prefix)]:
                ensured_path = key[len(key_prefix):]
                if ensured_path == path or ensured_path.startswith(prefix):
                    _ensured_dirs.discard(key)

    def _ensure_parent_dirs(self, remote_path: str) -> None:
        parent = remote_path.rsplit("/", 1)[0]
        prefix = self.cfg.root_path + "/"
        if parent == self.cfg.root_path:
            relative = ""
        elif parent.startswith(prefix):
            relative = parent[len(prefix):]
        else:
            return
        current = self.cfg.root_path
        for segment in ([] if not relative else relative.split("/")):
            current = f"{current}/{segment}"
            key = f"{self.cfg.app_key}:{current}"
            with _dir_lock:
                if key in _ensured_dirs:
                    continue
            payload = self._api_call(
                "创建目录",
                lambda token, directory=current: self._send(
                    "POST",
                    f"{API_BASE}/rest/2.0/xpan/file",
                    token,
                    params={"method": "create"},
                    data={"path": directory, "size": "0", "isdir": "1", "rtype": "3"},
                ),
            )
            errno = _errno_of(payload)
            if errno not in (0, None, -8):
                self._raise_api_error("创建目录", payload)
            with _dir_lock:
                _ensured_dirs.add(key)

    def create_directory(self, object_name: str) -> None:
        """在应用目录下创建（含补齐父级）目录；目录已存在时不报错。"""
        self.cfg.require()
        remote = self._remote_path(object_name)
        if remote == self.cfg.root_path:
            self._ensure_parent_dirs(remote + "/_")
            return
        self._ensure_parent_dirs(remote + "/_")

    def _locate_upload(self, remote_path: str, upload_id: str) -> str:
        payload = self._api_call(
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
        errno = _errno_of(payload)
        if errno not in (0, None):
            self._raise_api_error("获取上传域名", payload)
        host = ""
        servers = payload.get("servers")
        if isinstance(servers, list):
            for item in servers:
                if isinstance(item, dict):
                    server = str(item.get("server") or "").strip()
                    if server.startswith("https://"):
                        host = server.rstrip("/")
                        break
        if not host:
            raw_host = str(payload.get("host") or "").strip().rstrip("/")
            if raw_host:
                host = raw_host if raw_host.startswith("https://") else "https://" + raw_host
        if not host:
            raise BusinessException("百度网盘未返回可用的上传域名")
        return host

    def _upload_block(
        self,
        upload_base: str,
        remote_path: str,
        upload_id: str,
        index: int,
        block: bytes,
        expected_md5: str,
    ) -> None:
        payload: dict[str, Any] | None = None
        last_error: BusinessException | None = None
        for attempt in range(2):
            try:
                payload = self._api_call(
                    "上传分片",
                    lambda token: self._send(
                        "POST",
                        f"{upload_base}/rest/2.0/pcs/superfile2",
                        token,
                        params={
                            "method": "upload",
                            "type": "tmpfile",
                            "path": remote_path,
                            "uploadid": upload_id,
                            "partseq": str(index),
                        },
                        files={"file": (f"part_{index}", block, "application/octet-stream")},
                        timeout=120.0,
                    ),
                )
                break
            except BusinessException as exc:
                last_error = exc
                if attempt == 0 and "网络" in str(exc):
                    continue
                raise
        if payload is None:
            raise last_error or BusinessException("百度网盘上传分片失败")
        errno = _errno_of(payload)
        if errno not in (0, None):
            self._raise_api_error("上传分片", payload)
        md5 = payload.get("md5")
        if md5 and str(md5).lower() != expected_md5:
            raise BusinessException("百度网盘分片校验失败")

    def _save_reader(self, object_name: str, size: int, open_reader: Callable[[], BinaryIO]) -> None:
        self.cfg.require()
        if size <= 0:
            raise BusinessException("百度网盘不支持上传空文件")
        if size > UPLOAD_BLOCK_SIZE * MAX_UPLOAD_BLOCKS:
            raise BusinessException("文件超过百度网盘单文件 4GB 限制")
        remote = self._remote_path(object_name)
        self._ensure_parent_dirs(remote)
        md5s: list[str] = []
        total = 0
        with open_reader() as handle:
            while True:
                block = handle.read(UPLOAD_BLOCK_SIZE)
                if not block:
                    break
                total += len(block)
                md5s.append(hashlib.md5(block).hexdigest())
        if total != size:
            raise BusinessException("上传文件大小不一致，请重新上传")
        if not md5s:
            raise BusinessException("百度网盘不支持上传空文件")

        pre_payload = self._api_call(
            "预上传",
            lambda token: self._send(
                "POST",
                f"{API_BASE}/rest/2.0/xpan/file",
                token,
                params={"method": "precreate"},
                data={
                    "path": remote,
                    "size": str(size),
                    "isdir": "0",
                    "block_list": json.dumps(md5s, separators=(",", ":")),
                    "autoinit": "1",
                    "rtype": "3",
                },
            ),
        )
        self._expect_ok("预上传", pre_payload)
        upload_id = str(pre_payload.get("uploadid") or "")
        if not upload_id:
            raise BusinessException("百度网盘预上传未返回 uploadid")
        needed = pre_payload.get("block_list")
        if needed is None:
            needed = list(range(len(md5s)))
        try:
            needed_indexes = [int(item) for item in needed]
        except (TypeError, ValueError) as exc:
            raise BusinessException("百度网盘预上传返回的分片序号异常") from exc
        if needed_indexes:
            upload_base = self._locate_upload(remote, upload_id)
            with open_reader() as handle:
                for index in needed_indexes:
                    if index < 0 or index >= len(md5s):
                        raise BusinessException("百度网盘预上传返回的分片序号异常")
                    handle.seek(index * UPLOAD_BLOCK_SIZE)
                    block = handle.read(UPLOAD_BLOCK_SIZE)
                    if not block:
                        raise BusinessException("读取待上传分片失败")
                    self._upload_block(upload_base, remote, upload_id, index, block, md5s[index])
        create_payload = self._api_call(
            "创建文件",
            lambda token: self._send(
                "POST",
                f"{API_BASE}/rest/2.0/xpan/file",
                token,
                params={"method": "create"},
                data={
                    "path": remote,
                    "size": str(size),
                    "isdir": "0",
                    "block_list": json.dumps(md5s, separators=(",", ":")),
                    "uploadid": upload_id,
                    "rtype": "3",
                },
            ),
        )
        self._expect_ok("创建文件", create_payload)

    def save(self, object_name: str, data: bytes) -> None:
        if not isinstance(data, (bytes, bytearray)):
            raise BusinessException("百度网盘仅支持字节数据上传")
        raw = bytes(data)
        self._save_reader(object_name, len(raw), lambda: io.BytesIO(raw))
        self._store_cache(object_name, raw)

    def save_file(self, object_name: str, file_path: Path) -> None:
        self.cfg.require()
        if not file_path.is_file():
            raise BusinessException("待上传文件不存在")
        size = file_path.stat().st_size
        self._save_reader(object_name, size, lambda: file_path.open("rb"))
        self._store_cache_file(object_name, file_path)

    # ------------------------------------------------------------------ query / download / delete
    def stat(self, object_name: str, *, dlink: bool = False) -> dict[str, Any] | None:
        self.cfg.require()
        remote = self._remote_path(object_name)
        data: dict[str, Any] = {"target": json.dumps([remote], ensure_ascii=False)}
        if dlink:
            data["dlink"] = "1"
        payload = self._api_call(
            "查询文件",
            lambda token: self._send(
                "POST",
                f"{API_BASE}/rest/2.0/xpan/file",
                token,
                params={"method": "filemetas"},
                data=data,
            ),
        )
        errno = _errno_of(payload)
        if errno in NOT_FOUND_ERROR_CODES:
            return None
        if errno not in (0, None):
            self._raise_api_error("查询文件", payload)
        info = payload.get("info") or payload.get("list") or []
        if isinstance(info, dict):
            info = [info]
        if not info:
            return None
        item = info[0]
        if not isinstance(item, dict):
            return None
        item_errno = _errno_of(item)
        if item_errno in NOT_FOUND_ERROR_CODES:
            return None
        if item_errno not in (0, None):
            self._raise_api_error("查询文件", item)
        return item

    def exists(self, object_name: str) -> bool:
        try:
            return self.stat(object_name) is not None
        except Exception:
            return False

    def _download_to(self, path: Path, dlink: str, token: str, expected_size: Any = None) -> None:
        url = _append_query_param(dlink, "access_token", token)
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_name(path.name + f".{os.getpid()}.{threading.get_ident()}.tmp")
        written = 0
        try:
            with self._client(httpx.Timeout(30.0, read=300.0)) as client:
                with client.stream("GET", url, headers={"User-Agent": USER_AGENT}) as resp:
                    if resp.status_code in (401, 403):
                        raise _TokenRefreshNeeded()
                    if resp.status_code >= 400:
                        raise BusinessException(f"百度网盘下载失败（HTTP {resp.status_code}）")
                    with tmp.open("wb") as handle:
                        for chunk in resp.iter_bytes(chunk_size=1024 * 1024):
                            if chunk:
                                handle.write(chunk)
                                written += len(chunk)
            if expected_size is not None:
                try:
                    expected = int(expected_size)
                except (TypeError, ValueError):
                    expected = -1
                if expected >= 0 and written != expected:
                    raise BusinessException("百度网盘下载校验失败：文件大小不一致")
            os.replace(tmp, path)
        except httpx.HTTPError as exc:
            raise BusinessException("百度网盘下载失败：网络错误") from exc
        finally:
            try:
                if tmp.exists():
                    tmp.unlink()
            except OSError:
                pass

    def ensure_cached(self, object_name: str) -> Path:
        self.cfg.require()
        path = self.cache_path(object_name)
        if path.is_file():
            try:
                os.utime(path, None)
            except OSError:
                pass
            return path
        lock = _file_lock_for(str(path))
        with lock:
            if path.is_file():
                return path
            meta = self.stat(object_name, dlink=True)
            if meta is None:
                raise BusinessException("文件不存在:" + object_name)
            dlink = str(meta.get("dlink") or "").strip()
            if not dlink:
                raise BusinessException("百度网盘未返回下载地址")
            try:
                self._download_to(path, dlink, self.access_token(), meta.get("size"))
            except _TokenRefreshNeeded:
                self._download_to(path, dlink, self.access_token(force_refresh=True), meta.get("size"))
            self._evict_cache(keep=path)
            return path

    def read_bytes(self, object_name: str) -> bytes:
        path = self.ensure_cached(object_name)
        try:
            return path.read_bytes()
        except OSError as exc:
            raise BusinessException("读取文件失败") from exc

    def _open_download_stream(
        self,
        dlink: str,
        token: str,
        byte_range: tuple[int, int | None] | None = None,
    ) -> DownloadStream:
        url = _append_query_param(dlink, "access_token", token)
        headers = {"User-Agent": USER_AGENT}
        if byte_range is not None:
            start, end = byte_range
            headers["Range"] = f"bytes={start}-{'' if end is None else end}"
        client = self._client(httpx.Timeout(30.0, read=300.0))
        context = client.stream("GET", url, headers=headers)
        try:
            response = context.__enter__()
        except httpx.HTTPError as exc:
            client.close()
            raise BusinessException("百度网盘下载失败：网络错误") from exc
        except Exception:
            client.close()
            raise
        if response.status_code in (401, 403):
            context.__exit__(None, None, None)
            client.close()
            raise _TokenRefreshNeeded()
        if response.status_code >= 400:
            status = response.status_code
            context.__exit__(None, None, None)
            client.close()
            raise BusinessException(f"百度网盘下载失败（HTTP {status}）")
        start_offset = 0
        if byte_range is not None and response.status_code == 206:
            start_offset = int(byte_range[0])
        return DownloadStream(client=client, context=context, response=response, start_offset=start_offset)

    def open_download_stream(
        self,
        object_name: str,
        byte_range: tuple[int, int | None] | None = None,
    ) -> DownloadStream:
        self.cfg.require()
        meta = self.stat(object_name, dlink=True)
        if meta is None:
            raise BusinessException("文件不存在:" + object_name)
        dlink = str(meta.get("dlink") or "").strip()
        if not dlink:
            raise BusinessException("百度网盘未返回下载地址")
        try:
            return self._open_download_stream(dlink, self.access_token(), byte_range)
        except _TokenRefreshNeeded:
            return self._open_download_stream(dlink, self.access_token(force_refresh=True), byte_range)

    def _delete_remote_paths(self, remote_paths: list[str], what: str = "删除文件", *, adaptive: bool = False) -> None:
        payload = self._api_call(
            what,
            lambda token: self._send(
                "POST",
                f"{API_BASE}/rest/2.0/xpan/file",
                token,
                params={"method": "filemanager", "opera": "delete"},
                data={"async": "1" if adaptive else "0", "filelist": json.dumps(remote_paths, ensure_ascii=False)},
            ),
        )
        errno = _errno_of(payload)
        if errno not in (0, None) and errno not in NOT_FOUND_ERROR_CODES:
            self._raise_api_error(what, payload)
        info = payload.get("info")
        if isinstance(info, list):
            for item in info:
                if isinstance(item, dict):
                    item_errno = _errno_of(item)
                    if item_errno not in (0, None) and item_errno not in NOT_FOUND_ERROR_CODES:
                        self._raise_api_error(what, item)
        for path in remote_paths:
            self._forget_ensured(path)

    def delete(self, object_name: str, *, adaptive: bool = False) -> None:
        self.cfg.require()
        try:
            remote = self._remote_path(object_name)
            self._delete_remote_paths([remote], adaptive=adaptive)
        finally:
            self.remove_cached(object_name)

    def move(self, old_key: str, new_key: str) -> None:
        self.cfg.require()
        old_remote = self._remote_path(old_key)
        new_remote = self._remote_path(new_key)
        if old_remote == new_remote:
            return
        self._ensure_parent_dirs(new_remote)
        dest, _slash, new_name = new_remote.rpartition("/")
        payload = self._api_call(
            "移动文件",
            lambda token: self._send(
                "POST",
                f"{API_BASE}/rest/2.0/xpan/file",
                token,
                params={"method": "filemanager", "opera": "move"},
                data={
                    "async": "0",
                    "filelist": json.dumps(
                        [{"path": old_remote, "dest": dest, "newname": new_name}],
                        ensure_ascii=False,
                    ),
                },
            ),
        )
        self._expect_ok("移动文件", payload)
        info = payload.get("info")
        if isinstance(info, list) and info:
            first = info[0]
            if isinstance(first, dict):
                item_errno = _errno_of(first)
                if item_errno not in (0, None):
                    self._raise_api_error("移动文件", first)
        self._forget_ensured(old_remote)

    def list_dir(self, remote_dir: str) -> list[dict[str, Any]] | None:
        self.cfg.require()
        limit = 1000
        start = 0
        result: list[dict[str, Any]] = []
        while True:
            payload = self._api_call(
                "列目录",
                lambda token, offset=start: self._send(
                    "GET",
                    f"{API_BASE}/rest/2.0/xpan/file",
                    token,
                    params={"method": "list", "dir": remote_dir, "start": str(offset), "limit": str(limit)},
                ),
            )
            errno = _errno_of(payload)
            if errno in NOT_FOUND_ERROR_CODES:
                return None if start == 0 else result
            if errno not in (0, None):
                self._raise_api_error("列目录", payload)
            page = payload.get("list")
            if not isinstance(page, list) or not page:
                break
            result.extend(page)
            if len(page) < limit:
                break
            start += len(page)
        return result

    def remove_dir_if_empty(self, remote_dir: str, depth: int = 0) -> bool:
        """递归清理只含空子目录的目录；包含任何文件时返回 False 并保留。"""
        if depth > 8:
            return False
        try:
            items = self.list_dir(remote_dir)
            if items is None:
                return True
            if not items:
                self._delete_remote_paths([remote_dir], "清理空目录")
                return True
            if not all(isinstance(item, dict) and int(item.get("isdir") or 0) == 1 for item in items):
                return False
            for item in items:
                child = str(item.get("path") or "").rstrip("/")
                if not child or not self.remove_dir_if_empty(child, depth + 1):
                    return False
            remain = self.list_dir(remote_dir)
            if remain is None:
                return True
            if remain:
                return False
            self._delete_remote_paths([remote_dir], "清理空目录")
            return True
        except Exception:
            return False

    def token_info(self, *, force_refresh: bool = False) -> dict[str, Any]:
        token = self.access_token(force_refresh=force_refresh)
        data = self._load_token() or {}
        try:
            expires_at = float(data.get("expires_at")) if data.get("expires_at") else None
        except (TypeError, ValueError):
            expires_at = None
        return {
            "accessToken": token,
            "expiresAt": int(expires_at * 1000) if expires_at else None,
        }

    def direct_upload_info(self, object_name: str) -> dict[str, Any]:
        remote = self._remote_path(object_name)
        info = self.token_info()
        info.update(
            {
                "remotePath": remote,
                "appName": self.cfg.app_name,
                "rootPath": self.cfg.root_path,
            }
        )
        return info

    def download_ticket(self, object_name: str) -> dict[str, Any]:
        meta = self.stat(object_name, dlink=True)
        if meta is None:
            raise BusinessException("百度网盘文件不存在:" + object_name)
        dlink = str(meta.get("dlink") or "").strip()
        if not dlink:
            raise BusinessException("百度网盘未返回下载地址")
        url = _append_query_param(dlink, "access_token", self.access_token())
        return {
            "url": url,
            "headers": {"User-Agent": USER_AGENT},
            "size": meta.get("size"),
        }

    # ------------------------------------------------------------------ status
    def status(self) -> dict[str, Any]:
        cfg = self.cfg
        token = self._load_token() or {}
        now = time.time()
        try:
            expires_at = float(token.get("expires_at")) if token.get("expires_at") else None
        except (TypeError, ValueError):
            expires_at = None
        token_matches = bool(cfg.app_key and (token.get("app_key") in (None, cfg.app_key)))
        linked = bool(
            token
            and not token.get("revoked")
            and token_matches
            and (token.get("access_token") or token.get("refresh_token"))
        )
        from jt_workbench.services.storage_config import load_runtime_storage_config

        return {
            "storeType": load_runtime_storage_config(self.settings).store_type,
            "configured": cfg.configured,
            "missing": cfg.missing(),
            "appName": cfg.app_name or None,
            "rootPath": cfg.root_path if cfg.app_name else None,
            "redirectUri": cfg.redirect_uri or None,
            "authorized": linked,
            "accessTokenExpired": bool(linked and expires_at is not None and expires_at <= now + TOKEN_REFRESH_MARGIN_SECONDS),
            "expiresAt": _iso_time(expires_at) if linked else None,
            "scope": token.get("scope") if linked else None,
            "authorizedPaths": token.get("authorized_paths") if linked else None,
            "lastError": load_token_error(self.settings),
            "cache": self.cache_stats(),
        }
