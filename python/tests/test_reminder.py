from __future__ import annotations

import json
import time
from datetime import date, datetime, timedelta

from jt_workbench.services import object_storage
from jt_workbench.services import reminder as service
from jt_workbench.services.reminder import Reminder
from conftest import Logger


def test_monthly_occurrence_clamps_month_end():
    row = Reminder(title="月末", type="monthly", event_date=date(2026, 1, 31), lunar=False)
    assert service.next_occurrence(row, date(2026, 2, 1)) == date(2026, 2, 28)
    assert service.next_occurrence(row, date(2026, 3, 1)) == date(2026, 3, 31)


def test_single_and_due_occurrence():
    row = Reminder(title="单次", type=None, event_date=date(2026, 12, 20), lunar=False)
    assert service.next_occurrence(row, date(2026, 12, 17)) == date(2026, 12, 20)
    assert service.due_occurrence(row, date(2026, 12, 17), [3]) == date(2026, 12, 20)
    assert service.due_occurrence(row, date(2026, 12, 17), [0]) is None


def test_lunar_preview_returns_three_dates():
    result = service.preview_occurrences(
        {
            "lunar": True,
            "type": "yearly",
            "lunarMonth": 1,
            "lunarDay": 1,
            "lunarLeap": False,
        }
    )
    assert len(result) == 3
    assert all(item.get("lunar") for item in result)
    assert result[0]["date"] < result[1]["date"] < result[2]["date"]


def test_scan_reads_netdisk_and_sends_once(settings, monkeypatch):
    today = datetime.now(service.SHANGHAI).date()
    sidecar = {
        "v": 1,
        "updatedAt": int(time.time() * 1000),
        "items": [
            {
                "id": "r1",
                "title": "测试提醒",
                "description": "备注",
                "type": "",
                "lunar": False,
                "eventDate": today.isoformat(),
                "remindOffsetsJson": "0",
                "remindOffsets": 0,
                "remindAt": "00:00",
                "enabled": True,
                "createdAt": 1,
                "updatedAt": 1,
            },
            {
                "id": "r2",
                "title": "已停用",
                "type": "",
                "eventDate": today.isoformat(),
                "remindOffsetsJson": "0",
                "remindAt": "00:00",
                "enabled": False,
            },
        ],
    }
    object_storage.save_object(
        settings,
        "baidu:工作台数据/提醒/reminders.json",
        json.dumps(sidecar, ensure_ascii=False).encode("utf-8"),
    )
    settings.config.update(
        {
            "email.username": "sender@example.com",
            "email.password": "secret",
            "email.default-to": ["to@example.com"],
            "email.provider": "qq",
        }
    )
    sent: list[tuple[str, str]] = []

    def fake_send(settings_arg, subject, html, to=None):
        sent.append((subject, html))

    monkeypatch.setattr(service, "send_mail", fake_send)
    logger = Logger()
    message = service.scan(settings, logger)
    assert "发送 1 封" in message
    assert len(sent) == 1
    assert sent[0][0] == "【提醒】测试提醒"
    again = service.scan(settings, logger)
    assert "发送 0 封" in again
    assert len(sent) == 1


def test_scan_without_mail_config_is_skipped(settings):
    message = service.scan(settings, Logger())
    assert "邮件通道未配置" in message or "读取网盘提醒失败" in message or "没有启用的提醒" in message


def test_client_item_from_row_converts_legacy_fields():
    item = service.client_item_from_row(
        {
            "id": "r1",
            "title": "生日",
            "description": "农历",
            "type": "yearly",
            "lunar": 1,
            "lunar_month": 8,
            "lunar_day": 15,
            "lunar_leap": 0,
            "remind_offsets": 7,
            "remind_offsets_json": "7,0",
            "remind_at": "09:00",
            "event_date": None,
            "enabled": 1,
            "create_time": "2026-12-01 10:00:00",
            "update_time": "2026-12-02 11:00:00",
        }
    )
    assert item["lunar"] is True
    assert item["lunarMonth"] == 8 and item["lunarDay"] == 15
    assert item["remindOffsetsJson"] == "7,0"
    assert item["eventDate"] is None
    assert item["updatedAt"] > item["createdAt"]


def test_single_reminder_does_not_trigger_before_due_time(settings, monkeypatch):
    tomorrow = datetime.now(service.SHANGHAI).date() + timedelta(days=1)
    sidecar = {
        "v": 1,
        "items": [
            {
                "id": "r3",
                "title": "明天事件",
                "type": "",
                "eventDate": tomorrow.isoformat(),
                "remindOffsetsJson": "1",
                "remindOffsets": 1,
                "remindAt": "23:59",
                "enabled": True,
            }
        ],
    }
    object_storage.save_object(
        settings,
        "baidu:工作台数据/提醒/reminders.json",
        json.dumps(sidecar, ensure_ascii=False).encode("utf-8"),
    )
    settings.config.update(
        {"email.username": "a@b.c", "email.password": "x", "email.default-to": ["t@b.c"], "email.provider": "qq"}
    )
    sent = []
    monkeypatch.setattr(service, "send_mail", lambda *a, **k: sent.append(a))
    message = service.scan(settings, Logger())
    if datetime.now(service.SHANGHAI).hour == 23 and datetime.now(service.SHANGHAI).minute >= 59:
        assert "发送 1 封" in message
    else:
        assert "发送 0 封" in message
    assert len(sent) in (0, 1)
