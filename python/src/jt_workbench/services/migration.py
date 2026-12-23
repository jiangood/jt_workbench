from __future__ import annotations

import json
import sqlite3
import time
from pathlib import Path
from typing import Any

from jt_workbench.models import ZSXQ_TABLES
from jt_workbench.netdisk_paths import (
    LEGACY_REMINDERS_SIDECAR,
    LEGACY_STOCKS_SIDECAR,
    PREVIOUS_REMINDERS_SIDECAR,
    PREVIOUS_STOCKS_SIDECAR,
)
from jt_workbench.services import object_storage, zsxq_netdisk
from jt_workbench.services.reminder import client_item_from_row
from jt_workbench.util import read_json_file, write_json_atomic

FLAGS = ("zsxq_db", "reminders", "stocks", "zsxq_export")


def _state_path(settings) -> Path:
    return settings.data_dir / "migration-state.json"


def _load_flags(settings) -> dict[str, Any]:
    data = read_json_file(_state_path(settings))
    return data if isinstance(data, dict) else {}


def _save_flags(settings, flags: dict[str, Any]) -> None:
    flags["updatedAt"] = int(time.time() * 1000)
    write_json_atomic(_state_path(settings), flags, private=True)


def _legacy_rows(legacy_db: Path, table: str) -> list[dict[str, Any]]:
    if not legacy_db.is_file():
        return []
    conn = sqlite3.connect(f"file:{legacy_db}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
    try:
        exists = conn.execute(
            "select name from sqlite_master where type='table' and name=?", (table,)
        ).fetchone()
        if not exists:
            return []
        rows = conn.execute(f'select * from "{table}"').fetchall()
        return [dict(row) for row in rows]
    except sqlite3.Error:
        return []
    finally:
        conn.close()


def _copy_table(legacy_db: Path, target_db: Path, table: str) -> int:
    rows = _legacy_rows(legacy_db, table)
    if not rows:
        return 0
    dest = sqlite3.connect(str(target_db))
    try:
        cols = [row[1] for row in dest.execute(f'pragma table_info("{table}")').fetchall()]
        common = [col for col in cols if col in rows[0]]
        if not common:
            return 0
        placeholders = ",".join("?" for _ in common)
        quoted_cols = ",".join(f'"{col}"' for col in common)
        sql = f'insert or replace into "{table}" ({quoted_cols}) values ({placeholders})'
        dest.executemany(sql, [tuple(row.get(col) for col in common) for row in rows])
        dest.commit()
        return len(rows)
    finally:
        dest.close()


def _read_sidecar_items(
    settings, sidecar: str, legacy_sidecars: tuple[str, ...] = ()
) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    for candidate in (*legacy_sidecars, sidecar):
        if not candidate:
            continue
        key = f"{object_storage.KEY_PREFIX}{candidate}"
        if not object_storage.object_exists(settings, key):
            continue
        try:
            raw = object_storage.read_object(settings, key)
            data = json.loads(raw.decode("utf-8"))
        except Exception:
            continue
        if isinstance(data, list):
            candidate_items = data
        elif isinstance(data, dict):
            candidate_items = data.get("items") or data.get("reminders") or data.get("content") or []
        else:
            candidate_items = []
        items.extend(item for item in candidate_items if isinstance(item, dict))
    return items


def _write_sidecar(settings, sidecar: str, items: list[dict[str, Any]]) -> None:
    payload = {
        "v": 1,
        "updatedAt": int(time.time() * 1000),
        "items": items,
    }
    data = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    object_storage.save_object(settings, f"{object_storage.KEY_PREFIX}{sidecar}", data)


def _merge_reminders(settings) -> int:
    legacy_items = [
        client_item_from_row(row) for row in _legacy_rows(settings.legacy_db_path, "reminder")
    ]
    existing = _read_sidecar_items(
        settings,
        settings.reminder_sidecar,
        (PREVIOUS_REMINDERS_SIDECAR, LEGACY_REMINDERS_SIDECAR),
    )
    merged: dict[str, dict[str, Any]] = {}
    for item in existing:
        item_id = str(item.get("id") or "").strip()
        if item_id:
            merged[item_id] = item
    added = 0
    target_exists = object_storage.object_exists(
        settings, f"{object_storage.KEY_PREFIX}{settings.reminder_sidecar}"
    )
    changed = not existing or not target_exists
    for item in legacy_items:
        item_id = item.get("id") or ""
        if not item_id:
            continue
        old = merged.get(item_id)
        if old is None:
            merged[item_id] = item
            added += 1
            changed = True
            continue
        try:
            old_ts = int(old.get("updatedAt") or 0)
        except (TypeError, ValueError):
            old_ts = 0
        try:
            new_ts = int(item.get("updatedAt") or 0)
        except (TypeError, ValueError):
            new_ts = 0
        if new_ts >= old_ts:
            merged[item_id] = item
            changed = True
    if changed:
        _write_sidecar(settings, settings.reminder_sidecar, list(merged.values()))
    return added


def _stock_item(row: dict[str, Any]) -> dict[str, Any]:
    def ts(value: Any) -> int | None:
        if value is None:
            return None
        if isinstance(value, (int, float)):
            return int(value)
        text = str(value).strip()
        if not text:
            return None
        try:
            return int(float(text))
        except ValueError:
            pass
        try:
            from datetime import datetime

            return int(datetime.fromisoformat(text.replace("Z", "+00:00")).timestamp() * 1000)
        except Exception:
            return None

    created = ts(row.get("create_time")) or int(time.time() * 1000)
    updated = ts(row.get("update_time")) or created
    code = str(row.get("code") or "").strip().lower() or None
    return {
        "id": str(row.get("id") or ""),
        "code": code,
        "name": str(row.get("name") or "").strip(),
        "tag": row.get("tag") or None,
        "controllingShareholder": row.get("controlling_shareholder") or None,
        "actualController": row.get("actual_controller") or None,
        "entryPrice": row.get("entry_price"),
        "heavyPrice": row.get("heavy_price"),
        "tp1": row.get("tp1"),
        "tp2": row.get("tp2"),
        "yearInit": row.get("year_init"),
        "dividendYield": row.get("dividend_yield"),
        "prevChg": row.get("prev_chg"),
        "updDate": row.get("upd_date") or None,
        "enabled": True if row.get("enabled") is None else bool(row.get("enabled")),
        "createdAt": created,
        "updatedAt": updated,
    }


def _merge_stocks(settings) -> int:
    legacy_items = [_stock_item(row) for row in _legacy_rows(settings.legacy_db_path, "stock_watch")]
    legacy_items = [item for item in legacy_items if item.get("id")]
    existing = _read_sidecar_items(
        settings,
        settings.stocks_sidecar,
        (PREVIOUS_STOCKS_SIDECAR, LEGACY_STOCKS_SIDECAR),
    )
    merged: dict[str, dict[str, Any]] = {}
    for item in existing:
        item_id = str(item.get("id") or "").strip()
        if item_id:
            merged[item_id] = item
    added = 0
    target_exists = object_storage.object_exists(
        settings, f"{object_storage.KEY_PREFIX}{settings.stocks_sidecar}"
    )
    changed = not existing or not target_exists
    for item in legacy_items:
        item_id = item["id"]
        old = merged.get(item_id)
        if old is None:
            merged[item_id] = item
            added += 1
            changed = True
            continue
        try:
            old_ts = int(old.get("updatedAt") or 0)
        except (TypeError, ValueError):
            old_ts = 0
        try:
            new_ts = int(item.get("updatedAt") or 0)
        except (TypeError, ValueError):
            new_ts = 0
        if new_ts >= old_ts:
            merged[item_id] = item
            changed = True
    if changed:
        _write_sidecar(settings, settings.stocks_sidecar, list(merged.values()))
    return added


def _export_zsxq(settings, logger) -> dict[str, Any]:
    cookie = (settings.get_string("zsxq.cookie") or "").strip()
    if cookie:
        zsxq_netdisk.seed_cookie(settings, cookie)
    factory = settings.session_factory
    if factory is None:
        raise RuntimeError("数据库尚未初始化")
    with factory() as db:
        result = zsxq_netdisk.export_topics(
            settings,
            db,
            group_ids=None,
            message="服务端旧数据迁移到网盘",
            sync_at=int(time.time() * 1000),
            logger=logger,
        )
    if result.get("error"):
        raise RuntimeError(str(result.get("error")))
    if result.get("skipped"):
        raise RuntimeError(str(result.get("message") or "百度网盘未授权"))
    return result


def migrate_legacy(settings, logger, *, force: bool = False) -> dict[str, Any]:
    summary: dict[str, Any] = {"skipped": False, "steps": {}, "errors": []}
    legacy = settings.legacy_db_path
    if not legacy.is_file():
        return {"skipped": True, "message": f"未找到旧数据库：{legacy}", "steps": {}, "errors": []}
    flags = _load_flags(settings)
    if not force and all(flags.get(flag) for flag in FLAGS):
        return {"skipped": True, "message": "旧数据已完成迁移", "steps": {}, "errors": []}

    def run_step(name: str, fn):
        if not force and flags.get(name):
            summary["steps"][name] = "done"
            return
        try:
            detail = fn()
            flags[name] = True
            flags[f"{name}Error"] = None
            summary["steps"][name] = detail if detail is not None else "done"
            _save_flags(settings, flags)
        except Exception as exc:
            flags[f"{name}Error"] = str(exc)
            summary["errors"].append(f"{name}: {exc}")
            summary["steps"][name] = f"error: {exc}"
            _save_flags(settings, flags)
            if logger is not None:
                logger.warning("迁移步骤 %s 失败：%s", name, exc)

    def copy_zsxq_db():
        if settings.db_path is None:
            raise RuntimeError("缺少 worker 数据库路径")
        copied = {}
        for table in ZSXQ_TABLES:
            copied[table] = _copy_table(legacy, settings.db_path, table)
        return f"已复制 {sum(copied.values())} 行"

    run_step("zsxq_db", copy_zsxq_db)
    run_step("reminders", lambda: f"新增 {_merge_reminders(settings)} 条提醒")
    run_step("stocks", lambda: f"新增 {_merge_stocks(settings)} 条鱼池记录")
    run_step("zsxq_export", lambda: _export_zsxq(settings, logger))

    summary["flags"] = _load_flags(settings)
    return summary


def migrate_legacy_auto(settings, logger) -> None:
    try:
        result = migrate_legacy(settings, logger)
        if result.get("skipped"):
            return
        logger.info("旧数据迁移完成：%s", result.get("steps"))
        if result.get("errors"):
            logger.warning("旧数据迁移存在失败项：%s", result.get("errors"))
    except Exception as exc:
        logger.warning("旧数据迁移异常：%s", exc)
