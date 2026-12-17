from __future__ import annotations

from datetime import date, datetime
from typing import Any

from open_admin.core.utils import fmt_dt


def dt(value: datetime | None) -> str | None:
    return fmt_dt(value)


def iso_date(value: date | datetime | None) -> str | None:
    if value is None:
        return None
    return value.strftime("%Y-%m-%d")


def audit_fields(row: Any) -> dict[str, Any]:
    return {
        "id": row.id,
        "createUser": row.create_user,
        "createTime": dt(row.create_time),
        "updateUser": row.update_user,
        "updateTime": dt(row.update_time),
    }


def strip_none(data: dict[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in data.items() if v is not None}
