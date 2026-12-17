from __future__ import annotations

import io
import math
import re
import time

import httpx
from openpyxl import Workbook

from jt_workbench.util import audit_fields

TAG_SPLIT = re.compile(r"[,，、;；]+")
SINA_LINE = re.compile(r'hq_str_((?:sh|sz|bj)\d{6})="([^"]*)"')
TENCENT_LINE = re.compile(r'v_((?:sh|sz|bj)\d{6})="([^"]*)"')
CNBC_BAR = re.compile(
    r'"close":"(-?\d+(?:\.\d+)?)","volume":\d+,"tradeTime":"\d{14}","tradeTimeinMills":(\d+)'
)
VIX_YAHOO_URL = (
    "https://query1.finance.yahoo.com/v8/finance/chart/%5EVIX"
    "?interval=1d&range=1mo&includePrePost=false"
)
VIX_CNBC_QUOTE_URL = (
    "https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol"
    "?symbols=.VIX&requestMethod=itv&noform=1&partnerId=2&fund=1&exthrs=1&output=json&events=1"
)
VIX_CNBC_CHART_URL = "https://ts-api.cnbc.com/harmony/app/charts/1M.json?symbol=.VIX"
VIX_HISTORY_LIMIT = 30
_vix_yahoo_skip_until = 0.0
_dividend_yield_cache: dict[str, float] = {}


def _round(value: float, digits: int) -> float:
    scale = 10 ** digits
    return math.floor(value * scale + 0.5) / scale


def round2(value: float) -> float:
    return _round(value, 2)


def round4(value: float) -> float:
    return _round(value, 4)


def split_tags(raw: str | None) -> list[str]:
    if not raw or not str(raw).strip():
        return []
    result: list[str] = []
    for part in TAG_SPLIT.split(str(raw)):
        tag = part.strip()
        if tag and tag not in result:
            result.append(tag)
    return result


def normalize_tag(raw: str | None) -> str | None:
    tags = split_tags(raw)
    return ",".join(tags) if tags else None


def has_tag(raw: str | None, target: str | None) -> bool:
    if not raw or not str(raw).strip() or not target or not str(target).strip():
        return False
    return str(target).strip() in split_tags(raw)


def serialize_stock(row) -> dict:
    data = audit_fields(row)
    data.update(
        {
            "code": row.code,
            "name": row.name,
            "tag": row.tag,
            "controllingShareholder": row.controlling_shareholder,
            "actualController": row.actual_controller,
            "entryPrice": row.entry_price,
            "heavyPrice": row.heavy_price,
            "tp1": row.tp1,
            "tp2": row.tp2,
            "yearInit": row.year_init,
            "dividendYield": row.dividend_yield,
            "prevChg": row.prev_chg,
            "updDate": row.upd_date,
            "enabled": row.enabled,
        }
    )
    return data


def normalize_payload(payload: dict, *, creating: bool = False) -> dict:
    values = dict(payload or {})
    code = values.get("code")
    if code is not None:
        text = str(code).strip().lower()
        values["code"] = text or None
    name = values.get("name")
    if name is not None:
        text = str(name).strip()
        values["name"] = text or None
    values["tag"] = normalize_tag(values.get("tag"))
    for key in ("controllingShareholder", "actualController", "updDate"):
        if values.get(key) is not None:
            text = str(values.get(key)).strip()
            values[key] = text or None
    if values.get("enabled") is None:
        values["enabled"] = True
    return values


def build_export(rows: list, *, tag: str | None = None, keyword: str | None = None) -> bytes:
    kw = (keyword or "").strip().lower()
    tag_filter = (tag or "").strip()
    selected = []
    for row in sorted(rows, key=lambda r: (r.code is None, r.code or "")):
        if tag_filter and not has_tag(row.tag, tag_filter):
            continue
        if kw and kw not in (row.name or "").lower() and kw not in (row.code or "").lower():
            continue
        selected.append(row)

    wb = Workbook()
    ws = wb.active
    ws.title = "鱼池"
    headers = [
        "代码",
        "名称",
        "标签",
        "控股股东",
        "实际控制人",
        "入场价",
        "重仓价",
        "止盈1",
        "止盈2",
        "年初价",
        "股息率(%)",
        "更新日期",
        "状态",
    ]
    ws.append(headers)
    for row in selected:
        auto_yield = _dividend_yield_cache.get(row.code) if row.code else None
        dividend = row.dividend_yield if row.dividend_yield is not None else auto_yield
        ws.append(
            [
                row.code,
                row.name,
                row.tag,
                row.controlling_shareholder,
                row.actual_controller,
                row.entry_price,
                row.heavy_price,
                row.tp1,
                row.tp2,
                row.year_init,
                dividend,
                row.upd_date,
                "停用" if row.enabled is False else "启用",
            ]
        )
    buffer = io.BytesIO()
    wb.save(buffer)
    return buffer.getvalue()


def _parse_float(text: str) -> float:
    try:
        return float(str(text).strip())
    except Exception:
        return 0.0


def _positive_or_none(text: str) -> float | None:
    try:
        value = float(str(text).strip())
        return value if value > 0 else None
    except Exception:
        return None


def _non_negative_or_none(text: str) -> float | None:
    try:
        value = float(str(text).strip())
        return value if value >= 0 else None
    except Exception:
        return None


def fetch_valuations(codes: str, client: httpx.Client) -> dict[str, dict]:
    global _dividend_yield_cache
    out: dict[str, dict] = {}
    try:
        resp = client.get(
            f"https://qt.gtimg.cn/q={codes}",
            headers={"Referer": "https://gu.qq.com/", "User-Agent": "Mozilla/5.0"},
            timeout=8.0,
        )
        if resp.status_code != 200:
            return out
        body = resp.content.decode("gb18030", errors="replace")
        for match in TENCENT_LINE.finditer(body):
            fields = match.group(2).split("~")
            if len(fields) <= 64:
                continue
            out[match.group(1)] = {
                "pe": _positive_or_none(fields[39]),
                "pb": _positive_or_none(fields[46]),
                "dividendYield": _non_negative_or_none(fields[64]),
            }
    except Exception:
        return out
    if out:
        _dividend_yield_cache = {
            code: value["dividendYield"]
            for code, value in out.items()
            if value.get("dividendYield") is not None
        }
    return out


def fetch_quotes(rows: list) -> list[dict]:
    watch = [
        row
        for row in sorted(rows, key=lambda r: (r.code is None, r.code or ""))
        if row.enabled is not False and row.code and str(row.code).strip()
    ]
    if not watch:
        return []
    codes = ",".join(str(row.code) for row in watch)
    name_map = {str(row.code): (row.name or "") for row in watch}
    quotes: list[dict] = []
    try:
        with httpx.Client(timeout=httpx.Timeout(10.0, connect=8.0), follow_redirects=True) as client:
            valuations = fetch_valuations(codes, client)
            resp = client.get(
                f"https://hq.sinajs.cn/list={codes}",
                headers={"Referer": "https://finance.sina.com.cn", "User-Agent": "Mozilla/5.0"},
                timeout=10.0,
            )
            if resp.status_code == 200:
                body = resp.content.decode("gb18030", errors="replace")
                for match in SINA_LINE.finditer(body):
                    code = match.group(1)
                    fields = match.group(2).split(",")
                    if len(fields) < 32:
                        continue
                    prev_close = _parse_float(fields[2])
                    raw_price = _parse_float(fields[3])
                    pre_open = not (raw_price > 0)
                    base = prev_close if prev_close > 0 else 0.0
                    price = base if pre_open else raw_price
                    change = 0.0 if pre_open else price - base
                    change_pct = 0.0 if (pre_open or base == 0) else (change / base) * 100.0
                    valuation = valuations.get(code)
                    quotes.append(
                        {
                            "code": code,
                            "name": name_map.get(code, fields[0]),
                            "price": round2(price),
                            "change": round2(change),
                            "changePct": round4(change_pct),
                            "preOpen": pre_open,
                            "prevClose": round2(prev_close),
                            "time": f"{fields[30]} {fields[31]}".strip(),
                            "pe": valuation["pe"] if valuation else None,
                            "pb": valuation["pb"] if valuation else None,
                            "dividendYield": valuation["dividendYield"] if valuation else None,
                        }
                    )
    except Exception:
        return quotes
    return quotes


def _extract_quoted_number(text: str | None, key: str) -> float | None:
    if not text:
        return None
    match = re.search(rf'"{re.escape(key)}"\s*:\s*"\s*([+-]?\d+(?:\.\d+)?)', text)
    if not match:
        return None
    try:
        return float(match.group(1))
    except ValueError:
        return None


def _fetch_vix_yahoo(client: httpx.Client) -> dict | None:
    resp = client.get(
        VIX_YAHOO_URL,
        headers={"User-Agent": "Mozilla/5.0", "Accept": "application/json"},
        timeout=12.0,
    )
    if resp.status_code != 200:
        return None
    try:
        payload = resp.json()
    except ValueError:
        return None
    result = (payload.get("chart") or {}).get("result") if isinstance(payload, dict) else None
    if not isinstance(result, list) or not result:
        return None
    item = result[0] or {}
    meta = item.get("meta") if isinstance(item.get("meta"), dict) else {}
    current = meta.get("regularMarketPrice")
    prev = meta.get("chartPreviousClose")
    market_time_sec = meta.get("regularMarketTime")
    symbol = meta.get("symbol") or "^VIX"
    timestamps = item.get("timestamp") or []
    quote = (item.get("indicators") or {}).get("quote") or []
    closes = quote[0].get("close") if quote and isinstance(quote[0], dict) else []
    history: list[dict] = []
    for idx in range(min(len(timestamps or []), len(closes or []))):
        close = closes[idx]
        if close is None:
            continue
        history.append({"t": int(timestamps[idx]) * 1000, "close": round2(float(close))})
    if current is None and history:
        current = history[-1]["close"]
    if prev is None and len(history) >= 2:
        prev = history[-2]["close"]
    if current is None:
        return None
    change = float(current) - float(prev) if prev is not None else None
    change_pct = (change / float(prev) * 100.0) if (change is not None and prev) else None
    return {
        "available": True,
        "source": "yahoo",
        "symbol": symbol,
        "price": round2(float(current)),
        "prevClose": None if prev is None else round2(float(prev)),
        "change": None if change is None else round2(change),
        "changePct": None if change_pct is None else round4(change_pct),
        "marketTime": None if market_time_sec is None else int(market_time_sec) * 1000,
        "history": history,
    }


def _fetch_vix_cnbc(client: httpx.Client) -> dict | None:
    qresp = client.get(
        VIX_CNBC_QUOTE_URL,
        headers={"User-Agent": "Mozilla/5.0", "Accept": "application/json"},
        timeout=10.0,
    )
    if qresp.status_code != 200:
        return None
    qj = qresp.text
    last = _extract_quoted_number(qj, "last")
    if last is None:
        return None
    prev = _extract_quoted_number(qj, "previous_day_closing")
    change = _extract_quoted_number(qj, "change")
    change_pct = _extract_quoted_number(qj, "change_pct")
    history: list[dict] = []
    try:
        cresp = client.get(
            VIX_CNBC_CHART_URL,
            headers={"User-Agent": "Mozilla/5.0", "Accept": "application/json"},
            timeout=10.0,
        )
        if cresp.status_code == 200:
            for match in CNBC_BAR.finditer(cresp.text):
                history.append(
                    {
                        "t": int(match.group(2)),
                        "close": round2(float(match.group(1))),
                    }
                )
    except Exception:
        pass
    if len(history) > VIX_HISTORY_LIMIT:
        history = history[-VIX_HISTORY_LIMIT:]
    if change is None and prev is not None:
        change = last - prev
    if change_pct is None and change is not None and prev:
        change_pct = change / prev * 100.0
    if prev is None and len(history) >= 2:
        prev = float(history[-2]["close"])
        change = last - prev
        change_pct = change / prev * 100.0 if prev else None
    market_time = int(history[-1]["t"]) if history else None
    return {
        "available": True,
        "source": "cnbc",
        "symbol": "^VIX",
        "price": round2(last),
        "prevClose": None if prev is None else round2(prev),
        "change": None if change is None else round2(change),
        "changePct": None if change_pct is None else round4(change_pct),
        "marketTime": market_time,
        "history": history,
    }


def fetch_vix() -> dict:
    global _vix_yahoo_skip_until
    data = None
    with httpx.Client(follow_redirects=True, timeout=httpx.Timeout(12.0, connect=8.0)) as client:
        if time.time() >= _vix_yahoo_skip_until:
            try:
                data = _fetch_vix_yahoo(client)
            except Exception:
                data = None
            if data is None:
                _vix_yahoo_skip_until = time.time() + 600
        if data is None:
            try:
                data = _fetch_vix_cnbc(client)
            except Exception:
                data = None
    return data if data is not None else {"available": False}
