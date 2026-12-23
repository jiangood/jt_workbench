from __future__ import annotations

import json
import sqlite3

from jt_workbench.config import load_settings, load_baidu_token
from jt_workbench.models import init_database
from jt_workbench.services import migration as migration_service
from conftest import Logger


def _create_legacy_db(path):
    conn = sqlite3.connect(str(path))
    conn.executescript(
        """
        create table sys_config (
            id varchar(36) primary key, create_user varchar(36), create_time datetime,
            update_user varchar(36), update_time datetime,
            config_key varchar(100) unique not null, config_value text
        );
        create table reminder (
            id varchar(36) primary key, create_user varchar(36), create_time datetime,
            update_user varchar(36), update_time datetime,
            title varchar(255), description text, type varchar(255), lunar boolean,
            lunar_month integer, lunar_day integer, lunar_leap boolean,
            remind_offsets integer, remind_offsets_json varchar(255), remind_at varchar(255),
            event_date date, last_sent_at bigint, last_error text, enabled boolean
        );
        create table stock_watch (
            id varchar(36) primary key, create_user varchar(36), create_time datetime,
            update_user varchar(36), update_time datetime,
            code varchar(255), name varchar(255), tag varchar(512),
            controlling_shareholder varchar(255), actual_controller varchar(255),
            entry_price float, heavy_price float, tp1 float, tp2 float, year_init float,
            dividend_yield float, prev_chg float, upd_date varchar(255), enabled boolean
        );
        create table zsxq_group (
            id varchar(36) primary key, create_user varchar(36), create_time datetime,
            update_user varchar(36), update_time datetime,
            name varchar(1024), introduction varchar(2048), owner_id varchar(255),
            owner varchar(255), logo varchar(1024), member_count integer, enabled boolean
        );
        """
    )
    conn.execute(
        "insert into sys_config (id, config_key, config_value) values (?,?,?)",
        ("c1", "email.default-to", json.dumps(["to@example.com"])),
    )
    conn.execute(
        "insert into sys_config (id, config_key, config_value) values (?,?,?)",
        ("c2", "storage.baidu.app-key", json.dumps("test-app-key")),
    )
    conn.execute(
        "insert into sys_config (id, config_key, config_value) values (?,?,?)",
        ("c3", "storage.baidu.secret-key", json.dumps("test-secret-key")),
    )
    conn.execute(
        "insert into sys_config (id, config_key, config_value) values (?,?,?)",
        ("c4", "storage.baidu.app-name", json.dumps("music-test-app")),
    )
    conn.execute(
        "insert into sys_config (id, config_key, config_value) values (?,?,?)",
        ("c5", "storage.baidu.access-token", json.dumps("legacy-access")),
    )
    conn.execute(
        "insert into sys_config (id, config_key, config_value) values (?,?,?)",
        ("c6", "storage.baidu.refresh-token", json.dumps("refresh-1")),
    )
    conn.execute(
        "insert into sys_config (id, config_key, config_value) values (?,?,?)",
        ("c7", "storage.baidu.token-expires-at", json.dumps(9999999999)),
    )
    conn.execute(
        "insert into sys_config (id, config_key, config_value) values (?,?,?)",
        ("c8", "zsxq.cookie", json.dumps("zsxq_access_token=legacy")),
    )
    conn.execute(
        "insert into reminder (id, title, description, type, lunar, remind_offsets, remind_offsets_json, "
        "remind_at, event_date, enabled, create_time, update_time) values (?,?,?,?,?,?,?,?,?,?,?,?)",
        (
            "r-legacy",
            "旧提醒",
            "描述",
            "",
            0,
            0,
            "0",
            "09:00",
            "2026-12-25",
            1,
            "2026-12-01 10:00:00",
            "2026-12-02 11:00:00",
        ),
    )
    conn.execute(
        "insert into stock_watch (id, code, name, tag, entry_price, heavy_price, tp1, tp2, enabled, "
        "create_time, update_time) values (?,?,?,?,?,?,?,?,?,?,?)",
        (
            "s-legacy",
            "sh600000",
            "浦发银行",
            "银行,蓝筹",
            10.5,
            9.5,
            12.0,
            15.0,
            1,
            "2026-12-01 10:00:00",
            "2026-12-02 11:00:00",
        ),
    )
    conn.execute(
        "insert into zsxq_group (id, name, owner_id, owner, enabled) values (?,?,?,?,?)",
        ("g-legacy", "旧星球", "1001", "星主", 1),
    )
    conn.commit()
    conn.close()


def test_legacy_config_and_token_import(monkeypatch, tmp_path, fake_baidu):
    legacy = tmp_path / "open-admin.db"
    _create_legacy_db(legacy)
    monkeypatch.setenv("SYS_DATA_DIR", str(tmp_path))
    monkeypatch.setenv("LEGACY_DB_PATH", str(legacy))
    for key in ("BAIDU_APP_KEY", "BAIDU_SECRET_KEY", "BAIDU_APP_NAME", "BAIDU_ACCESS_TOKEN", "BAIDU_REFRESH_TOKEN"):
        monkeypatch.delenv(key, raising=False)
    settings = load_settings(tmp_path)
    assert settings.get_string("storage.baidu.app-key") == "test-app-key"
    assert settings.get_string("storage.baidu.app-name") == "music-test-app"
    assert settings.get("email.default-to") == ["to@example.com"]
    token = load_baidu_token(settings)
    assert token and token["access_token"] == "legacy-access"
    assert settings.config_path.is_file() and settings.token_path.is_file()


def test_migrate_legacy_to_netdisk(monkeypatch, tmp_path, fake_baidu):
    legacy = tmp_path / "open-admin.db"
    _create_legacy_db(legacy)
    monkeypatch.setenv("SYS_DATA_DIR", str(tmp_path))
    monkeypatch.setenv("LEGACY_DB_PATH", str(legacy))
    for key in ("BAIDU_APP_KEY", "BAIDU_SECRET_KEY", "BAIDU_APP_NAME", "BAIDU_ACCESS_TOKEN", "BAIDU_REFRESH_TOKEN"):
        monkeypatch.delenv(key, raising=False)
    settings = load_settings(tmp_path)
    init_database(settings)
    logger = Logger()
    result = migration_service.migrate_legacy(settings, logger)
    assert result["errors"] == [], result
    assert result["steps"]["zsxq_db"] == "已复制 1 行"
    assert "新增 1 条提醒" in result["steps"]["reminders"]
    assert "新增 1 条鱼池记录" in result["steps"]["stocks"]

    reminders = json.loads(
        fake_baidu.files["/apps/music-test-app/工作台数据/提醒/reminders.json"].decode("utf-8")
    )
    assert reminders["items"][0]["id"] == "r-legacy"
    assert reminders["items"][0]["title"] == "旧提醒"
    stocks = json.loads(fake_baidu.files["/apps/music-test-app/工作台数据/鱼池/stocks.json"].decode("utf-8"))
    assert stocks["items"][0]["code"] == "sh600000"
    assert stocks["items"][0]["entryPrice"] == 10.5
    assert stocks["items"][0]["controllingShareholder"] is None
    assert fake_baidu.files["/apps/music-test-app/工作台数据/知识星球/config.json"]
    meta = json.loads(fake_baidu.files["/apps/music-test-app/工作台数据/知识星球/meta.json"].decode("utf-8"))
    assert meta["groups"][0]["name"] == "旧星球"
    with settings.session_factory() as db:
        from sqlalchemy import select
        from jt_workbench.models import ZsxqGroup

        assert db.execute(select(ZsxqGroup)).scalars().one().name == "旧星球"

    # 幂等：再次执行直接跳过
    again = migration_service.migrate_legacy(settings, logger)
    assert again["skipped"] is True
