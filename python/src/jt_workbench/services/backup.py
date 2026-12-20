from __future__ import annotations

import io
import os
import shutil
import sqlite3
import subprocess
import tempfile
import threading
import zipfile
from datetime import datetime
from pathlib import Path
from urllib.parse import urlparse

from open_admin import BusinessException, JobResult
from open_admin.core.config_specs import ConfigService
from jt_workbench.services import object_storage

BACKUP_PREFIX = "private/db-backup/"
BACKUP_DIR = "private/db-backup"
BACKUP_FOLDER = object_storage.NAMESPACE_FOLDERS["backup"]
BACKUP_KEY_PREFIX = object_storage.namespace_prefix("backup")
BACKUP_MIGRATE_LOCK = threading.Lock()
BACKUP_MIGRATING = False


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


def _backup_key_prefix(settings) -> str:
    if object_storage.backend_type(settings) == "BAIDU":
        return BACKUP_KEY_PREFIX
    return BACKUP_PREFIX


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


def _list_baidu_keys(settings) -> list[str]:
    try:
        backend = object_storage.baidu_client(settings)
        remote_dir = f"{backend.cfg.root_path}/{BACKUP_FOLDER}"
        items = backend.list_dir(remote_dir) or []
        keys: list[str] = []
        for item in items:
            if not isinstance(item, dict) or int(item.get("isdir") or 0) != 0:
                continue
            name = str(item.get("server_filename") or "").strip()
            if name.startswith("jt-workbench-") and name.endswith(".zip"):
                keys.append(BACKUP_KEY_PREFIX + name)
        return keys
    except Exception:
        return []


def _list_legacy_keys(settings) -> list[str]:
    storage = (getattr(settings, "file_store_type", "LOCAL") or "LOCAL").upper()
    return _list_s3_keys(settings) if storage == "S3" else _list_local_keys(settings)


def _current_backup_keys(settings) -> list[str]:
    if object_storage.backend_type(settings) == "BAIDU":
        return _list_baidu_keys(settings)
    return _list_legacy_keys(settings)


def _cleanup(settings, config: ConfigService, logger) -> int:
    keep = max(0, int(config.get("backup.keep-count") or 14))
    if keep <= 0:
        return 0
    try:
        keys = _current_backup_keys(settings)
        if len(keys) <= keep:
            return 0
        keys.sort(reverse=True)
        removed = 0
        for key in keys[keep:]:
            try:
                object_storage.delete_object(settings, key)
                removed += 1
            except Exception:
                pass
        return removed
    except Exception as exc:
        try:
            logger.warn(f"清理旧备份失败：{exc}")
        except Exception:
            pass
        return 0


def is_migrating() -> bool:
    with BACKUP_MIGRATE_LOCK:
        return BACKUP_MIGRATING


def migrate_legacy_backups(
    settings,
    logger,
    *,
    delete_source: bool = False,
    progress=None,
) -> str:
    """把旧存储中的数据库备份复制到百度网盘；可重复执行。"""
    global BACKUP_MIGRATING
    with BACKUP_MIGRATE_LOCK:
        if BACKUP_MIGRATING:
            raise BusinessException("已有备份迁移任务在执行")
        BACKUP_MIGRATING = True
    try:
        if object_storage.backend_type(settings) != "BAIDU":
            raise BusinessException("请先将「系统参数 → 存储设置 → 默认存储后端」切换为 BAIDU")
        legacy_keys = _list_legacy_keys(settings)
        if not legacy_keys:
            message = "没有需要迁移的旧数据库备份"
            try:
                logger.info(message)
            except Exception:
                pass
            if progress:
                try:
                    progress({"phase": "backup", "status": "done", "total": 0, "processed": 0, "migrated": 0, "skipped": 0, "failed": 0, "message": message})
                except Exception:
                    pass
            return message
        migrated = already = failed = 0
        total = len(legacy_keys)
        if progress:
            try:
                progress({"phase": "backup", "status": "running", "total": total, "processed": 0, "migrated": 0, "skipped": 0, "failed": 0, "message": f"待迁移数据库备份 {total} 个"})
            except Exception:
                pass
        for index, old_key in enumerate(sorted(legacy_keys), 1):
            filename = old_key.rsplit("/", 1)[-1]
            target = BACKUP_KEY_PREFIX + filename
            try:
                meta = object_storage.remote_meta(settings, target)
                if meta is not None:
                    already += 1
                else:
                    data = object_storage.read_object(settings, old_key)
                    object_storage.save_object(settings, target, data)
                    remote = object_storage.remote_meta(settings, target)
                    if remote is None or int(remote.get("size") or 0) != len(data):
                        raise BusinessException("迁移校验失败：远端文件大小不一致")
                    migrated += 1
                if delete_source:
                    try:
                        object_storage.delete_object(settings, old_key)
                    except Exception as exc:
                        try:
                            logger.warn(f"迁移成功但删除旧备份失败（{old_key}）：{exc}")
                        except Exception:
                            pass
                try:
                    logger.info(f"[{index}/{len(legacy_keys)}] 已迁移数据库备份 {filename}")
                except Exception:
                    pass
            except Exception as exc:
                failed += 1
                try:
                    logger.warn(f"[{index}/{len(legacy_keys)}] 迁移备份失败 {filename}：{exc}")
                except Exception:
                    pass
            if progress:
                try:
                    progress({"phase": "backup", "status": "running", "total": total, "processed": index, "migrated": migrated, "skipped": already, "failed": failed, "message": f"数据库备份 {index}/{total}：{filename}"})
                except Exception:
                    pass
        summary = f"数据库备份迁移完成：成功 {migrated}，续跑跳过 {already}，失败 {failed}"
        try:
            logger.info(summary)
        except Exception:
            pass
        if progress:
            try:
                progress({"phase": "backup", "status": "done", "total": total, "processed": total, "migrated": migrated, "skipped": already, "failed": failed, "message": summary})
            except Exception:
                pass
        return summary
    finally:
        with BACKUP_MIGRATE_LOCK:
            BACKUP_MIGRATING = False


def backup_database(settings, db, logger) -> JobResult:
    url = db.get_bind().url.render_as_string(hide_password=False)
    config = ConfigService(db, settings)
    ts = datetime.now().strftime("%Y%m%d-%H%M%S")
    filename = f"jt-workbench-{ts}.zip"
    key = _backup_key_prefix(settings) + filename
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

        object_storage.save_object(settings, key, data)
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
