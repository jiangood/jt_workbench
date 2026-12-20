from __future__ import annotations

import threading
from datetime import datetime, timezone
from typing import Any

_LOCK = threading.Lock()
_STATE: dict[str, Any] = {
    "running": False,
    "phase": "idle",
    "message": None,
    "startedAt": None,
    "finishedAt": None,
    "updatedAt": None,
    "lastError": None,
    "phases": {},
}


def _now() -> str:
    return datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")


def _default_phase() -> dict[str, Any]:
    return {
        "status": "pending",
        "total": None,
        "processed": 0,
        "migrated": 0,
        "skipped": 0,
        "failed": 0,
        "message": None,
        "startedAt": None,
        "finishedAt": None,
    }


def reset() -> None:
    with _LOCK:
        _STATE.update(
            {
                "running": False,
                "phase": "idle",
                "message": None,
                "startedAt": None,
                "finishedAt": None,
                "updatedAt": _now(),
                "lastError": None,
                "phases": {},
            }
        )


def start(mode: str) -> None:
    with _LOCK:
        _STATE.update(
            {
                "running": True,
                "mode": mode,
                "phase": "starting",
                "message": "准备开始自动迁移",
                "startedAt": _now(),
                "finishedAt": None,
                "updatedAt": _now(),
                "lastError": None,
                "phases": {
                    "note": _default_phase(),
                    "backup": _default_phase(),
                    "zsxq": _default_phase(),
                },
            }
        )


def finish(message: str | None = None, *, error: str | None = None) -> None:
    with _LOCK:
        _STATE["running"] = False
        _STATE["phase"] = "done" if not error else "error"
        _STATE["message"] = message
        _STATE["lastError"] = error
        _STATE["finishedAt"] = _now()
        _STATE["updatedAt"] = _now()


def set_phase(phase: str, *, status: str = "running", message: str | None = None, total: int | None = None) -> None:
    with _LOCK:
        _STATE["phase"] = phase
        _STATE["message"] = message
        _STATE["updatedAt"] = _now()
        phases = _STATE.setdefault("phases", {})
        item = phases.setdefault(phase, _default_phase())
        item["status"] = status
        if total is not None:
            item["total"] = total
        if message is not None:
            item["message"] = message
        if status == "running" and not item.get("startedAt"):
            item["startedAt"] = _now()
        if status in {"done", "skipped", "error"}:
            item["finishedAt"] = _now()


def update_phase(
    phase: str,
    *,
    total: int | None = None,
    processed: int | None = None,
    migrated: int | None = None,
    skipped: int | None = None,
    failed: int | None = None,
    message: str | None = None,
    status: str | None = None,
) -> None:
    with _LOCK:
        _STATE["updatedAt"] = _now()
        if message is not None:
            _STATE["message"] = message
        phases = _STATE.setdefault("phases", {})
        item = phases.setdefault(phase, _default_phase())
        for key, value in (
            ("total", total),
            ("processed", processed),
            ("migrated", migrated),
            ("skipped", skipped),
            ("failed", failed),
            ("message", message),
            ("status", status),
        ):
            if value is not None:
                item[key] = value
        if status == "running" and not item.get("startedAt"):
            item["startedAt"] = _now()
        if status in {"done", "skipped", "error"}:
            item["finishedAt"] = _now()


def snapshot() -> dict[str, Any]:
    with _LOCK:
        import copy

        return copy.deepcopy(_STATE)
