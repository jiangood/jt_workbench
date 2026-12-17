from __future__ import annotations

import io
import os
import shutil
import sqlite3
import subprocess
import tempfile
import zipfile
from datetime import datetime
from pathlib import Path
from urllib.parse import urlparse

from open_admin import JobResult
from open_admin.core.config_specs import ConfigService
from open_admin.core.files import save_physical

BACKUP_PREFIX = "private/db-backup/"
BACKUP_DIR = "private/db-backup"


def _db_path_from_url(url: str) -> Path | None:
    if not url.startswith("sqlite"):
        return None
    if url.startswith("sqlite:////"):
        return Path("/" + url[len("sqlite:////"):])
    if url.startswith("sqlite:///"):
        return Path(url[len("sqlite:///"):])
    return None


def _zip_bytes(file_path: Path, arcname: str) -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.write(file_path, arcname=arcname)
    return buffer.getvalue()


def _list_local_keys(settings) -> list[str]:
    directory = Path(settings.upload_dir) / "private" / "db-backup"
    if not directory.is_dir():
        return []
    result = []
    for item in directory.iterdir():
        if item.is_file() and item.name.startswith("jt-workbench-") and item.name.endswith(".zip"):
            result.append(BACKUP_PREFIX + item.name)
    return result


def _list_s3_keys(settings) -> list[str]:
    try:
        from open_admin.core.files import _s3_bucket, _s3_client
    except Exception:
        return []
    try:
        client = _s3_client(settings)
        bucket = _s3_bucket(settings)
        keys: list[str] = []
        token = None
        while True:
            kwargs = {"Bucket": bucket, "Prefix": BACKUP_PREFIX}
            if token:
                kwargs["ContinuationToken"] = token
            resp = client.list_objects_v2(**kwargs)
            for obj in resp.get("Contents") or []:
                name = str(obj.get("Key") or "")[len(BACKUP_PREFIX):]
                if name.startswith("jt-workbench-") and name.endswith(".zip"):
                    keys.append(BACKUP_PREFIX + name)
            token = resp.get("NextContinuationToken")
            if not resp.get("IsTruncated") or not token:
                break
        return keys
    except Exception:
        return []


def _cleanup(settings, config: ConfigService, logger) -> int:
    keep = max(0, int(config.get("backup.keep-count") or 14))
    if keep <= 0:
        return 0
    try:
        storage = (settings.file_store_type or "LOCAL").upper()
        keys = _list_s3_keys(settings) if storage == "S3" else _list_local_keys(settings)
        if len(keys) <= keep:
            return 0
        keys.sort(reverse=True)
        removed = 0
        from open_admin.core.files import delete_physical

        for key in keys[keep:]:
            delete_physical(settings, key)
            removed += 1
        return removed
    except Exception as exc:
        try:
            logger.warn(f"清理旧备份失败：{exc}")
        except Exception:
            pass
        return 0


def backup_database(settings, db, logger) -> JobResult:
    url = db.get_bind().url.render_as_string(hide_password=False)
    config = ConfigService(db, settings)
    ts = datetime.now().strftime("%Y%m%d-%H%M%S")
    filename = f"jt-workbench-{ts}.zip"
    key = BACKUP_PREFIX + filename
    try:
        if url.startswith("sqlite"):
            path = _db_path_from_url(url)
            if path is None or not path.is_file():
                msg = f"SQLite 数据库文件不存在：{url}"
                try:
                    logger.warn(msg)
                except Exception:
                    pass
                return JobResult.skip(msg)
            fd, temp_name = tempfile.mkstemp(suffix=".db")
            os.close(fd)
            temp_path = Path(temp_name)
            try:
                source = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
                target = sqlite3.connect(str(temp_path))
                try:
                    source.backup(target)
                finally:
                    target.close()
                    source.close()
                data = _zip_bytes(temp_path, f"jt-workbench-{ts}.db")
            finally:
                temp_path.unlink(missing_ok=True)
        elif url.startswith("mysql"):
            if shutil.which("mysqldump") is None:
                msg = "当前环境未安装 mysqldump，暂不支持 MySQL 自动备份"
                try:
                    logger.warn(msg)
                except Exception:
                    pass
                return JobResult.skip(msg)
            parsed = urlparse(url.replace("mysql+pymysql://", "mysql://", 1))
            fd, temp_name = tempfile.mkstemp(suffix=".sql")
            os.close(fd)
            temp_path = Path(temp_name)
            try:
                env = dict(os.environ)
                env["MYSQL_PWD"] = parsed.password or ""
                cmd = [
                    "mysqldump",
                    "-h", parsed.hostname or "127.0.0.1",
                    "-P", str(parsed.port or 3306),
                    "-u", parsed.username or "root",
                    parsed.path.lstrip("/"),
                ]
                with temp_path.open("wb") as out:
                    subprocess.run(cmd, stdout=out, stderr=subprocess.PIPE, env=env, check=True, timeout=600)
                data = _zip_bytes(temp_path, f"jt-workbench-{ts}.sql")
            finally:
                temp_path.unlink(missing_ok=True)
        else:
            msg = f"当前数据源不支持自动备份（{url}）"
            try:
                logger.warn(msg)
            except Exception:
                pass
            return JobResult.skip(msg)

        save_physical(settings, key, data)
        removed = _cleanup(settings, config, logger)
        size = len(data)
        size_text = f"{size} B" if size < 1024 else (f"{size / 1024:.1f} KB" if size < 1024 * 1024 else f"{size / 1024 / 1024:.1f} MB")
        message = f"备份完成：{key}（{size_text}）"
        if removed > 0:
            message += f"，已清理 {removed} 份旧备份"
        try:
            logger.info(message)
        except Exception:
            pass
        return JobResult.ok(message)
    except Exception as exc:
        try:
            logger.error(f"数据库备份失败：{exc}")
        except Exception:
            pass
        raise
