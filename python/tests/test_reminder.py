from __future__ import annotations

from datetime import date

from jt_workbench.models import Reminder
from jt_workbench.services import reminder as service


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
    assert all(item["lunar"] for item in result)
    assert result[0]["date"] < result[1]["date"] < result[2]["date"]


def test_reminder_api_lifecycle(client):
    resp = client.post(
        "/api/reminder/save",
        json={
            "title": "生日",
            "description": "农历生日",
            "lunar": True,
            "type": "yearly",
            "lunarMonth": 8,
            "lunarDay": 15,
            "lunarLeap": False,
            "remindOffsetsJson": "7,0",
            "remindOffsets": 7,
            "remindAt": "09:00",
            "enabled": True,
        },
    )
    data = resp.json()["data"]
    assert data["title"] == "生日"
    assert data["remindOffsetsJson"] == "7,0"
    assert data["remindOffsets"] == 7
    assert data["eventDate"] is None
    reminder_id = data["id"]

    page = client.post("/api/reminder/page", params={"page": 1, "size": 20}).json()["data"]
    assert page["totalElements"] == 1
    assert page["content"][0]["title"] == "生日"
    assert page["content"][0]["enabled"] is True

    preview = client.post(
        "/api/reminder/preview",
        json={"lunar": False, "type": "weekly", "eventDate": "2026-12-20"},
    ).json()["data"]
    assert len(preview) == 3

    bad = client.post(
        "/api/reminder/save",
        json={"title": "坏时间", "type": "daily", "eventDate": "2026-12-17", "remindAt": "9:00"},
    )
    assert bad.json()["success"] is False

    assert client.post("/api/reminder/toggle", json={"id": reminder_id}).json()["success"] is True
    assert client.get(f"/api/reminder/info/{reminder_id}").json()["data"]["enabled"] is False
    assert client.post("/api/reminder/delete", json={"id": reminder_id}).json()["success"] is True
    assert client.get(f"/api/reminder/info/{reminder_id}").json()["data"] is None


def test_reminder_meta(client):
    data = client.get("/api/reminder/meta").json()["data"]
    assert data["mailConfigured"] is False
    assert "today" in data
