from __future__ import annotations

import json
import logging
import threading
import time
from datetime import date, timedelta

import httpx

logger = logging.getLogger("jt_workbench.exchange")

CACHE_TTL = 3600.0
FAILURE_BACKOFF = 300.0
API_URL = "https://api.frankfurter.app/{start}..?from=USD&to=CNY"

_lock = threading.Lock()
_cache: dict = {"at": 0.0, "points": []}
_last_failure_at = 0.0


def normalize_range(value: str | None) -> str:
    text = (value or "").strip().lower()
    if text in ("1m", "6m", "1y"):
        return text
    return "3m"


def _round4(value: float) -> float:
    return round(value * 10000.0) / 10000.0


def parse_history(text: str | None) -> list[tuple[date, float]]:
    if not text:
        return []
    try:
        data = json.loads(text)
    except ValueError:
        return []
    rates = data.get("rates") if isinstance(data, dict) else None
    if not isinstance(rates, dict):
        return []
    points: list[tuple[date, float]] = []
    for day, item in rates.items():
        if not isinstance(item, dict) or "CNY" not in item:
            continue
        try:
            close = float(item["CNY"])
            parsed = date.fromisoformat(str(day))
        except (TypeError, ValueError):
            continue
        if close > 0:
            points.append((parsed, _round4(close)))
    points.sort(key=lambda item: item[0])
    return points


def _fetch() -> list[tuple[date, float]]:
    global _last_failure_at
    start = (date.today() - timedelta(days=372)).isoformat()
    try:
        with httpx.Client(timeout=httpx.Timeout(12.0, connect=8.0), follow_redirects=True) as client:
            resp = client.get(
                API_URL.format(start=start),
                headers={"User-Agent": "Mozilla/5.0", "Accept": "application/json"},
            )
        if resp.status_code != 200:
            _last_failure_at = time.time()
            return list(_cache.get("points") or [])
        points = parse_history(resp.text)
        if not points:
            _last_failure_at = time.time()
            return list(_cache.get("points") or [])
        _cache["at"] = time.time()
        _cache["points"] = points
        _last_failure_at = 0.0
        return points
    except Exception:
        _last_failure_at = time.time()
        return list(_cache.get("points") or [])


def load_history() -> list[tuple[date, float]]:
    now = time.time()
    points = _cache.get("points") or []
    if points and now - float(_cache.get("at") or 0) < CACHE_TTL:
        return points
    if now - _last_failure_at < FAILURE_BACKOFF:
        return points
    with _lock:
        points = _cache.get("points") or []
        if points and time.time() - float(_cache.get("at") or 0) < CACHE_TTL:
            return points
        return _fetch()


def select_range(points: list[tuple[date, float]], range_name: str, today: date) -> list[tuple[date, float]]:
    if range_name == "1m":
        start = today - timedelta(days=30)
    elif range_name == "6m":
        start = today - timedelta(days=183)
    elif range_name == "1y":
        start = today - timedelta(days=365)
    else:
        start = today - timedelta(days=92)
    return [p for p in points if start <= p[0] <= today]


def build_payload(history: list[tuple[date, float]], range_name: str) -> dict:
    latest_date, latest_close = history[-1]
    previous = history[-2][1] if len(history) >= 2 else None
    change = None if previous is None else _round4(latest_close - previous)
    change_pct = None if not previous else _round4(change / previous * 100.0)
    return {
        "available": True,
        "base": "USD",
        "quote": "CNY",
        "symbol": "USD/CNY",
        "source": "frankfurter",
        "sourceName": "欧洲央行参考汇率",
        "range": range_name,
        "price": latest_close,
        "prevClose": previous,
        "change": change,
        "changePct": change_pct,
        "asOf": latest_date.isoformat(),
        "history": [{"date": d.isoformat(), "close": c} for d, c in history],
    }


def usd_cny(requested_range: str | None) -> dict:
    range_name = normalize_range(requested_range)
    all_points = load_history()
    if not all_points:
        return {"available": False, "symbol": "USD/CNY", "range": range_name}
    history = select_range(all_points, range_name, date.today())
    if not history:
        return {"available": False, "symbol": "USD/CNY", "range": range_name}
    return build_payload(history, range_name)
