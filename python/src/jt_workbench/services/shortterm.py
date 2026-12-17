from __future__ import annotations

import base64
import gzip
import json
import math
import re
import threading
import time
import urllib.parse
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

import httpx
from sqlalchemy import select

from open_admin.models import uuid7
from jt_workbench.models import ShortKlineCache, ShortTrade

SHANGHAI = ZoneInfo("Asia/Shanghai")
TS_FMT = "%Y-%m-%d %H:%M:%S"
MARKET_URL = (
    "https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/"
    "Market_Center.getHQNodeData?page=%d&num=100&sort=symbol&asc=1&node=hs_a&symbol=&_s_r_a=page"
)
KLINE_URL = (
    "https://quotes.sina.cn/cn/api/json_v2.php/"
    "CN_MarketDataService.getKLineData?symbol=%s&scale=240&ma=no&datalen=%d"
)
ZT_POOL_URL = (
    "https://push2ex.eastmoney.com/getTopicZTPool?"
    "ut=7eea3edcaed734bea9cbfc24409ed989&dpt=wz.ztzt&Pageindex=%d&pagesize=200&sort=fbt%3Aasc&date=%s"
)
SINA_LINE = re.compile(r'var hq_str_([a-z]{2}\d{6})="([^"]*)";')
CODE_RE = re.compile(r"^(sh|sz|bj)\d{6}$")

CONSOLIDATION_DAYS = 30
BOX_MAX = 0.20
TREND_MAX = 8.0
TREND_MIN = -6.4
PRICE_MAX = 7.11
VOLUME_RATIO = 1.5
PRIOR60_MIN = -10.1563
BIAS20_MAX = 8.2914
AMP_DAY_MAX = 11.7172
VOL_VS20_MAX = 8.8315
REWARD_RISK_MAX = 6.4333
ENTRY_GAP_MIN = -2.7819
ENTRY_VS_SIGNAL_CLOSE_MIN = -11.7069
REQUEST_PAUSE_S = 0.12
ENTRY_WINDOW = 7
TARGET1_PCT = 32.0
TARGET2_PCT = 38.0
MAX_HOLD_DAYS = 14
PROTECT_TRIGGER_PCT = 8.0
PROTECT_LOCK_PCT = 3.0
TRADE_FEE = 0.0012

_executor_lock = threading.Lock()
_locks: dict[str, object] = {}
_calendar_lock = threading.Lock()
_calendar_cache: dict = {"at": 0.0, "days": []}
_series_cache: dict[str, dict] = {}
_market_cache: dict = {"at": 0.0, "map": {}}
_state_lock = threading.Lock()
_state = {
    "scan": {"running": False, "startedAt": None, "finishedAt": None, "limitUp": 0, "matched": 0, "added": 0, "message": "尚未扫描"},
    "backtest": {"running": False, "startedAt": None, "finishedAt": None, "progress": 0, "total": 0, "message": "尚未回测", "summary": None, "trades": []},
    "full": {"running": False, "startedAt": None, "finishedAt": None, "processed": 0, "total": 0, "failed": 0, "message": "尚未回测", "summary": None, "trades": []},
}


def _now_ts() -> str:
    return datetime.now(SHANGHAI).strftime(TS_FMT)


def _today() -> date:
    return datetime.now(SHANGHAI).date()


def _pause() -> None:
    if REQUEST_PAUSE_S > 0:
        time.sleep(REQUEST_PAUSE_S)


def _get(url: str, timeout: float = 12.0) -> str | None:
    try:
        with httpx.Client(timeout=httpx.Timeout(timeout, connect=8.0), follow_redirects=True) as client:
            resp = client.get(url, headers={"Referer": "https://finance.sina.com.cn", "User-Agent": "Mozilla/5.0"})
        if resp.status_code != 200:
            return None
        return resp.content.decode("utf-8", errors="replace")
    except Exception:
        return None


def _parse_num(value) -> float:
    try:
        return float(value)
    except (TypeError, ValueError):
        return 0.0


def _round(value: float, digits: int) -> float:
    scale = 10 ** digits
    return math.floor(value * scale + 0.5) / scale


def _round2(value: float) -> float:
    return _round(value, 2)


def _round1(value: float) -> float:
    return _round(value, 1)


def _fmt(value: str | None) -> str | None:
    return None if value is None else value


@dataclass
class Bar:
    day: str
    open: float
    high: float
    low: float
    close: float
    volume: float


def _bar_from(item: dict) -> Bar | None:
    if not isinstance(item, dict):
        return None
    day = str(item.get("day") or "").strip()
    if not day:
        return None
    return Bar(
        day=day,
        open=_parse_num(item.get("open")),
        high=_parse_num(item.get("high")),
        low=_parse_num(item.get("low")),
        close=_parse_num(item.get("close")),
        volume=_parse_num(item.get("volume")),
    )


def fetch_bars(symbol: str, length: int) -> list[Bar]:
    url = KLINE_URL % (urllib.parse.quote(symbol, safe=""), length)
    body = _get(url)
    if not body:
        return []
    try:
        data = json.loads(body)
    except ValueError:
        return []
    if not isinstance(data, list):
        return []
    return [bar for bar in (_bar_from(item) for item in data) if bar is not None]


def normalize_symbol(code: str | None) -> str | None:
    if not code:
        return None
    value = str(code).strip().lower()
    if CODE_RE.match(value):
        return value
    if re.fullmatch(r"\d{6}", value):
        if value.startswith("6"):
            return "sh" + value
        if value.startswith("0") or value.startswith("3"):
            return "sz" + value
        if value.startswith("4") or value.startswith("8"):
            return "bj" + value
    return None


def limit_pct(symbol: str) -> float:
    code = symbol[2:] if len(symbol) > 2 else symbol
    if symbol.startswith("bj") or code.startswith("4") or code.startswith("8"):
        return 0.30
    if code.startswith("300") or code.startswith("301") or code.startswith("688"):
        return 0.20
    return 0.10


def ma(bars: list[Bar], end: int, window: int) -> float:
    total = 0.0
    for i in range(end - window + 1, end + 1):
        total += bars[i].close
    return total / window


def trend_pct(bars: list[Bar], start: int, end: int) -> float:
    n = end - start + 1
    if n < 2:
        return 0.0
    sx = sy = sxx = sxy = 0.0
    for i in range(n):
        x = float(i)
        y = bars[start + i].close
        sx += x
        sy += y
        sxx += x * x
        sxy += x * y
    denom = n * sxx - sx * sx
    if denom == 0:
        return 0.0
    slope = (n * sxy - sx * sy) / denom
    mean = sy / n
    return 0.0 if mean == 0 else slope * n / mean * 100.0


# ---------------- quotes ----------------


def normalize_codes(codes: list[str]) -> list[str]:
    out: list[str] = []
    for raw in codes or []:
        if raw is None:
            continue
        code = str(raw).strip().lower()
        if CODE_RE.match(code) and code not in out:
            out.append(code)
        if len(out) >= 200:
            break
    return out


def short_quotes(codes: list[str]) -> list[dict]:
    valid = normalize_codes(codes)
    if not valid:
        return []
    quotes: list[dict] = []
    try:
        with httpx.Client(timeout=httpx.Timeout(10.0, connect=5.0)) as client:
            resp = client.get(
                "https://hq.sinajs.cn/list=" + ",".join(valid),
                headers={"Referer": "https://finance.sina.com.cn", "User-Agent": "Mozilla/5.0"},
                timeout=10.0,
            )
        if resp.status_code != 200:
            return quotes
        body = resp.content.decode("gbk", errors="replace")
        for match in SINA_LINE.finditer(body):
            f = match.group(2).split(",")
            if len(f) < 32:
                continue
            prev_close = _parse_num(f[2])
            raw_price = _parse_num(f[3])
            pre_open = not (raw_price > 0)
            price = prev_close if pre_open else raw_price
            change_pct = 0.0 if (pre_open or prev_close <= 0) else (price - prev_close) / prev_close * 100.0
            quotes.append(
                {
                    "code": match.group(1),
                    "name": f[0],
                    "price": _clean_round(price, 4),
                    "prevClose": _clean_round(prev_close, 4),
                    "open": _clean_round(_parse_num(f[1]), 4),
                    "high": _clean_round(_parse_num(f[4]), 4),
                    "low": _clean_round(_parse_num(f[5]), 4),
                    "changePct": _clean_round(change_pct, 4),
                    "preOpen": pre_open,
                    "time": f"{f[30]} {f[31]}".strip(),
                }
            )
    except Exception:
        return quotes
    return quotes


def _clean_round(value: float, digits: int):
    if not math.isfinite(value):
        return None
    if value == 0:
        return 0.0
    return _round(value, digits)


# ---------------- scan / backtest logic ----------------


def _entry_filters_pass(signal_bar: Bar, prev_bar: Bar, bars: list[Bar], entry_idx: int, entry_price: float) -> bool:
    stop = prev_bar.low
    if stop <= 0 or entry_price <= stop:
        return False
    entry_day = bars[entry_idx]
    prev_day = bars[entry_idx - 1]
    if prev_day.close > 0 and (entry_day.open / prev_day.close - 1) * 100 < ENTRY_GAP_MIN:
        return False
    if (entry_price / signal_bar.close - 1) * 100 < ENTRY_VS_SIGNAL_CLOSE_MIN:
        return False
    reward_risk = (entry_price * 0.10) / (entry_price - stop)
    return reward_risk <= REWARD_RISK_MAX


def _simulate_trade(candidate: dict, bars: list[Bar], idx: int, signal_date: date, symbol: str, name: str) -> dict:
    signal_bar = candidate["bar"]
    prev_bar = candidate["prev"]
    start = prev_bar.close
    stop = prev_bar.low
    end = min(len(bars) - 1, idx + ENTRY_WINDOW)
    base = {
        "signalDate": signal_date.isoformat(),
        "code": symbol,
        "name": name,
        "limitPrice": _round2(signal_bar.close),
        "startPrice": _round2(start),
        "prevLow": _round2(stop),
        "volumeRatio": _round(candidate["volumeRatio"], 4),
    }
    entry_idx = -1
    entry_price = 0.0
    for i in range(idx + 1, end + 1):
        bar = bars[i]
        if bar.low <= start:
            entry_idx = i
            entry_price = min(bar.open, start)
            break
    if entry_idx < 0:
        return {**base, "entryDate": None, "entryPrice": None, "exitDate": None, "exitPrice": None, "exitReason": "未触发", "returnPct": None, "holdDays": None}
    if not _entry_filters_pass(signal_bar, prev_bar, bars, entry_idx, entry_price):
        return {**base, "entryDate": None, "entryPrice": None, "exitDate": None, "exitPrice": None, "exitReason": "未满足入场条件", "returnPct": None, "holdDays": None}

    cur_stop = stop
    if bars[entry_idx].high >= entry_price * (1 + PROTECT_TRIGGER_PCT / 100):
        cur_stop = max(cur_stop, entry_price * (1 + PROTECT_LOCK_PCT / 100))
    nlimit = min(len(bars) - 1, entry_idx + MAX_HOLD_DAYS)
    exit_idx = -1
    p2 = 0.0
    p1 = 0.0
    sold1 = False
    reason = None
    for j in range(entry_idx + 1, nlimit + 1):
        bar = bars[j]
        stop_hit = False
        stop_px = 0.0
        if j == entry_idx + 1 and bars[entry_idx].close < cur_stop:
            stop_hit = True
            stop_px = bar.open
        elif bar.low <= cur_stop:
            stop_hit = True
            stop_px = min(bar.open, cur_stop)
        if stop_hit:
            exit_idx = j
            p2 = stop_px
            reason = "保护止盈" if cur_stop > stop else "止损"
            break
        if not sold1 and bar.high >= entry_price * (1 + TARGET1_PCT / 100):
            p1 = max(bar.open, entry_price * (1 + TARGET1_PCT / 100))
            sold1 = True
        if sold1 and bar.high >= entry_price * (1 + TARGET2_PCT / 100):
            exit_idx = j
            p2 = max(bar.open, entry_price * (1 + TARGET2_PCT / 100))
            reason = "分批目标"
            break
        if j == nlimit:
            exit_idx = j
            p2 = bar.close
            reason = "分批到期" if sold1 else "到期"
        if bar.high >= entry_price * (1 + PROTECT_TRIGGER_PCT / 100):
            cur_stop = max(cur_stop, entry_price * (1 + PROTECT_LOCK_PCT / 100))
    if exit_idx < 0:
        exit_idx = len(bars) - 1
        p2 = bars[exit_idx].close
        reason = "未平仓"
    if not sold1:
        exit_price = p2
        ret = (p2 - entry_price) / entry_price * 100
    else:
        exit_price = (p1 + p2) / 2.0
        ret = 0.5 * ((p1 - entry_price) / entry_price * 100) + 0.5 * ((p2 - entry_price) / entry_price * 100)
    hold = exit_idx - entry_idx + 1
    return {
        **base,
        "entryDate": bars[entry_idx].day,
        "entryPrice": _round2(entry_price),
        "exitDate": bars[exit_idx].day,
        "exitPrice": _round2(exit_price),
        "exitReason": reason,
        "returnPct": _round(ret, 2),
        "holdDays": hold,
    }


def evaluate(row: dict, bars: list[Bar], today: date) -> dict | None:
    if len(bars) < CONSOLIDATION_DAYS + 6:
        return None
    today_bar = bars[-1]
    if today_bar.day != today.isoformat():
        return None
    n = len(bars)
    prev = bars[n - 2]
    prev_prev = bars[n - 3]
    pct = limit_pct(row["symbol"])
    limit_price = _round2(prev.close * (1 + pct))
    if abs(today_bar.close - limit_price) > 0.011:
        return None
    if prev.close >= _round2(prev_prev.close * (1 + pct)) - 0.005:
        return None
    turnover = today_bar.volume / row["floatShares"] * 100 if row["floatShares"] > 0 else 0
    avg5 = sum(bars[i].volume for i in range(n - 6, n - 1)) / 5
    if avg5 <= 0 or today_bar.volume < avg5 * VOLUME_RATIO:
        return None
    if n - 2 - CONSOLIDATION_DAYS < 0:
        return None
    start = n - 1 - CONSOLIDATION_DAYS
    box_hi = -math.inf
    box_lo = math.inf
    platform_high = 0.0
    for i in range(start, n - 1):
        box_hi = max(box_hi, bars[i].high)
        box_lo = min(box_lo, bars[i].low)
        platform_high = max(platform_high, bars[i].close)
    if box_lo <= 0 or (box_hi - box_lo) / box_lo > BOX_MAX:
        return None
    trend40 = trend_pct(bars, start, n - 2)
    if abs(trend40) > TREND_MAX:
        return None
    si = n - 1
    prev_close_now = bars[n - 2].close
    if today_bar.close > PRICE_MAX:
        return None
    if si >= 61:
        base60 = bars[si - 61].close
        if base60 > 0 and (prev_close_now / base60 - 1) * 100 < PRIOR60_MIN:
            return None
    if prev_close_now <= 0 or (today_bar.high - today_bar.low) / prev_close_now * 100 > AMP_DAY_MAX:
        return None
    if si < 20:
        return None
    avg20c = sum(bars[k].close for k in range(si - 20, si)) / 20
    if avg20c > 0 and (prev_close_now / avg20c - 1) * 100 > BIAS20_MAX:
        return None
    if trend40 < TREND_MIN:
        return None
    avg20v = sum(bars[k].volume for k in range(si - 20, si)) / 20
    if avg20v > 0 and today_bar.volume / avg20v > VOL_VS20_MAX:
        return None
    if today_bar.close < platform_high:
        return None
    return {
        "row": row,
        "bar": today_bar,
        "prev": prev,
        "platformHigh": platform_high,
        "volumeRatio": today_bar.volume / avg5,
        "boxPct": _round1((box_hi - box_lo) / box_lo * 100),
        "trend40": _round1(trend40),
        "turnover": turnover,
    }


def _summarize(from_day: date, to_day: date, days: int, trades: list[dict]) -> dict:
    signals = len(trades)
    entered = [t for t in trades if t.get("returnPct") is not None]
    entries = len(entered)
    wins = len([t for t in entered if (t.get("returnPct") or 0) > 0])
    stops = len([t for t in entered if t.get("exitReason") == "止损"])
    avg = sum(t["returnPct"] for t in entered) / entries if entries else 0
    holds = [t["holdDays"] for t in entered if t.get("holdDays") is not None]
    avg_hold = sum(holds) / len(holds) if holds else 0
    win_sum = sum(t["returnPct"] for t in entered if t["returnPct"] > 0)
    loss_sum = sum(-t["returnPct"] for t in entered if t["returnPct"] < 0)
    pf = win_sum / loss_sum if loss_sum > 0 else (99 if win_sum > 0 else 0)
    annual = _annual_return(from_day, to_day, entered)
    return {
        "from": from_day.isoformat(),
        "to": to_day.isoformat(),
        "days": days,
        "signals": signals,
        "entries": entries,
        "entryRate": _round(entries * 100.0 / signals, 1) if signals else 0,
        "wins": wins,
        "winRate": _round(wins * 100.0 / entries, 1) if entries else 0,
        "avgReturn": _round(avg, 2),
        "stops": stops,
        "profitFactor": _round(pf, 2),
        "avgHoldDays": _round(avg_hold, 1),
        "annualReturn": annual,
    }


def _annual_return(from_day: date, to_day: date, entered: list[dict]) -> float:
    items = []
    for t in entered:
        if not t.get("entryDate") or not t.get("exitDate") or t.get("returnPct") is None:
            continue
        try:
            e = date.fromisoformat(t["entryDate"])
            x = date.fromisoformat(t["exitDate"])
        except ValueError:
            continue
        if from_day <= e <= to_day and x <= to_day:
            items.append((e, t))
    if not items:
        return 0.0
    items.sort(key=lambda pair: (pair[0], -float(pair[1].get("volumeRatio") or 0)))
    slot = [0.25, 0.25, 0.25, 0.25]
    busy_until = ["", "", "", ""]
    idx = 0
    while idx < len(items):
        day = items[idx][0].isoformat()
        j = idx
        while j < len(items) and items[j][0].isoformat() == day:
            j += 1
        free = [k for k in range(4) if busy_until[k] < day]
        f = 0
        for k in range(idx, j):
            if f >= len(free):
                break
            t = items[k][1]
            slot_idx = free[f]
            f += 1
            slot[slot_idx] *= 1 + t["returnPct"] / 100.0 - TRADE_FEE
            busy_until[slot_idx] = t["exitDate"]
        idx = j
    equity = sum(slot)
    cal_days = (to_day - from_day).days + 1
    if cal_days <= 0 or equity <= 0:
        return 0.0
    annual = (equity ** (365.0 / cal_days) - 1) * 100
    return _round(annual, 1)


def _index_of_day(bars: list[Bar], day: str) -> int:
    for i in range(len(bars) - 1, -1, -1):
        if bars[i].day == day:
            return i
    return -1


def _parse_bars_json(body: str | None) -> list[dict]:
    if not body:
        return []
    try:
        data = json.loads(body)
    except ValueError:
        return []
    return data if isinstance(data, list) else []


# ---------------- market meta / limit up ----------------


def _fetch_all_symbols() -> list[dict]:
    meta: dict[str, dict] = {}
    for page in range(1, 81):
        body = _get(MARKET_URL % page)
        if not body:
            break
        arr = _parse_bars_json(body)
        if not arr:
            break
        for n in arr:
            if not isinstance(n, dict):
                continue
            symbol = str(n.get("symbol") or "")
            if not (symbol.startswith("sh") or symbol.startswith("sz")):
                continue
            nmc = _parse_num(n.get("nmc"))
            price = _parse_num(n.get("trade"))
            shares = nmc * 10000.0 / price if nmc > 0 and price > 0 else 0
            meta.setdefault(symbol, {"symbol": symbol, "name": str(n.get("name") or ""), "floatShares": shares})
        _pause()
    if meta:
        _market_cache["map"] = meta
        _market_cache["at"] = time.time()
    return list(meta.values())


def _market_meta() -> dict[str, dict]:
    if _market_cache["map"] and time.time() - _market_cache["at"] < 3600:
        return _market_cache["map"]
    _fetch_all_symbols()
    return _market_cache["map"]


def _row_from_market(n: dict) -> dict | None:
    try:
        symbol = str(n.get("symbol") or "")
        if not symbol:
            return None
        nmc = _parse_num(n.get("nmc"))
        price = _parse_num(n.get("trade"))
        shares = nmc * 10000.0 / price if nmc > 0 and price > 0 else 0
        return {
            "symbol": symbol,
            "name": str(n.get("name") or ""),
            "close": price,
            "prevClose": _parse_num(n.get("settlement")),
            "floatShares": shares,
        }
    except Exception:
        return None


def _fetch_limit_ups() -> list[dict]:
    unique: dict[str, dict] = {}
    meta: dict[str, dict] = {}
    for page in range(1, 81):
        body = _get(MARKET_URL % page)
        if not body:
            break
        arr = _parse_bars_json(body)
        if not arr:
            break
        for n in arr:
            if not isinstance(n, dict):
                continue
            row = _row_from_market(n)
            if row is None:
                continue
            meta[row["symbol"]] = {"symbol": row["symbol"], "name": row["name"], "floatShares": row["floatShares"]}
            if "ST" in row["name"].upper():
                continue
            limit = _round2(row["prevClose"] * (1 + limit_pct(row["symbol"])))
            if abs(row["close"] - limit) <= 0.011:
                unique.setdefault(row["symbol"], row)
        _pause()
    if meta:
        _market_cache["map"] = meta
        _market_cache["at"] = time.time()
    return list(unique.values())


def _trading_days_between(from_day: date, to_day: date) -> list[str]:
    bars = fetch_bars("sh000001", 160)
    return [b.day for b in bars if from_day.isoformat() <= b.day <= to_day.isoformat()]


def _fetch_zt_pool(day: date) -> list[dict]:
    unique: dict[str, dict] = {}
    ymd = day.strftime("%Y%m%d")
    for page in range(0, 5):
        body = _get(ZT_POOL_URL % (page, ymd))
        if not body:
            break
        try:
            root = json.loads(body)
        except ValueError:
            break
        pool = ((root.get("data") or {}).get("pool")) if isinstance(root, dict) else None
        if not isinstance(pool, list) or not pool:
            break
        for n in pool:
            if not isinstance(n, dict):
                continue
            code = str(n.get("c") or "")
            if not code:
                continue
            market = int(_parse_num(n.get("m")))
            symbol = ("sh" if market == 1 else "sz") + code
            unique.setdefault(symbol, {"symbol": symbol, "name": str(n.get("n") or ""), "lbc": int(_parse_num(n.get("lbc")))})
        if len(pool) < 200:
            break
    return list(unique.values())


# ---------------- kline cache / calendar / batch / kline ----------------


def trading_days(days: int) -> list[str]:
    now = time.time()
    with _calendar_lock:
        cached = list(_calendar_cache["days"])
        if cached and now - _calendar_cache["at"] < 3600:
            return cached[-max(1, days):]
    try:
        bars = fetch_bars("sh000001", 120)
        values = [b.day for b in bars]
        if values:
            with _calendar_lock:
                _calendar_cache["days"] = values
                _calendar_cache["at"] = now
            return values[-max(1, days):]
    except Exception:
        pass
    return cached[-max(1, days):]


def kline(code: str, days: int) -> dict:
    symbol = normalize_symbol(code)
    if not symbol:
        raise ValueError("代码格式应为 sh600000 / sz000001 / bj430047")
    want = max(20, min(days, 300))
    all_bars = fetch_bars(symbol, min(want + 60, 500))
    if not all_bars:
        raise ValueError("没有取到行情数据")
    start = max(0, len(all_bars) - want)
    bars_out: list[dict] = []
    ma40: list = []
    ma60: list = []
    for i in range(start, len(all_bars)):
        b = all_bars[i]
        bars_out.append({"day": b.day, "open": b.open, "high": b.high, "low": b.low, "close": b.close, "volume": b.volume})
        ma40.append(_round2(ma(all_bars, i, 40)) if i >= 39 else None)
        ma60.append(_round2(ma(all_bars, i, 60)) if i >= 59 else None)
    name = symbol
    quotes = short_quotes([symbol])
    if quotes and quotes[0].get("name"):
        name = quotes[0]["name"]
    return {"code": symbol, "name": name, "bars": bars_out, "ma40": ma40, "ma60": ma60}


def kline_batch(codes: list[str], days: int) -> dict:
    want = max(10, min(days, 60))
    out: dict[str, list] = {}
    now = time.time()
    for raw in codes or []:
        symbol = normalize_symbol(raw)
        if not symbol:
            continue
        cached = _series_cache.get(symbol)
        if cached is None or now - cached["at"] > 300:
            try:
                all_bars = fetch_bars(symbol, 100)
                if len(all_bars) < 45:
                    _pause()
                    continue
                points = []
                for i in range(len(all_bars)):
                    if len(all_bars) - i > 60:
                        continue
                    points.append(
                        {
                            "day": all_bars[i].day,
                            "close": all_bars[i].close,
                            "ma40": _round2(ma(all_bars, i, 40)) if i >= 39 else None,
                        }
                    )
                cached = {"at": now, "bars": points}
                _series_cache[symbol] = cached
                _pause()
            except Exception:
                continue
        points = cached["bars"]
        out[symbol] = points[max(0, len(points) - want):]
    return out


def _cache_rows(db) -> dict[str, ShortKlineCache]:
    return {row.symbol: row for row in db.execute(select(ShortKlineCache)).scalars().all()}


def _parse_cached_bars(row: ShortKlineCache | None) -> list[Bar] | None:
    if row is None or not row.payload:
        return None
    try:
        raw = gzip.decompress(base64.b64decode(row.payload)).decode("utf-8")
        bars: list[Bar] = []
        for line in raw.split("\n"):
            if not line.strip():
                continue
            parts = line.split(",")
            if len(parts) < 6:
                continue
            bars.append(Bar(parts[0], _parse_num(parts[1]), _parse_num(parts[2]), _parse_num(parts[3]), _parse_num(parts[4]), _parse_num(parts[5])))
        return bars or None
    except Exception:
        return None


def _save_cached_bars(db, symbol: str, bars: list[Bar]) -> None:
    try:
        text = "".join(f"{b.day},{b.open},{b.high},{b.low},{b.close},{b.volume}\n" for b in bars)
        payload = base64.b64encode(gzip.compress(text.encode("utf-8"))).decode("ascii")
        row = db.get(ShortKlineCache, symbol)
        if row is None:
            row = ShortKlineCache(symbol=symbol)
            db.add(row)
        row.fetched_at = int(time.time() * 1000)
        row.payload = payload
        db.flush()
    except Exception:
        pass


def _fetch_bars_range(db, symbol: str, beg: date, end: date) -> list[Bar]:
    rows = _cache_rows(db)
    cached = rows.get(symbol)
    bars = _parse_cached_bars(cached)
    if bars:
        today = _today()
        if end < today:
            target = end.isoformat()
        else:
            days = trading_days(10)
            latest = days[-1] if days else end.isoformat()
            if latest == today.isoformat() and datetime.now(SHANGHAI).time() < datetime.strptime("15:05", "%H:%M").time() and len(days) >= 2:
                latest = days[-2]
            target = min(end.isoformat(), latest)
        if bars[-1].day >= target:
            return bars
        if cached and cached.fetched_at and int(time.time() * 1000) - cached.fetched_at <= 12 * 3600000:
            return bars
    all_bars = fetch_bars(symbol, 700)
    _pause()
    if all_bars:
        _save_cached_bars(db, symbol, all_bars)
        db.commit()
    return all_bars


# ---------------- lookup / expire / scan ----------------


def _to_lookup_row(symbol: str, name: str | None, float_shares: float, bars: list[Bar], idx: int, day: date, db) -> dict | None:
    row = {"symbol": symbol, "name": name or symbol, "close": bars[idx].close, "prevClose": bars[idx - 1].close, "floatShares": float_shares}
    ma60 = ma(bars, idx, 60)
    bias60 = (bars[idx].close - ma60) / ma60 * 100 if ma60 > 0 else 0
    candidate = evaluate(row, bars[: idx + 1], day)
    if candidate is None:
        return None
    touched = False
    stopped = False
    max_high = 0.0
    for i in range(idx + 1, min(len(bars), idx + 11)):
        bar = bars[i]
        if bar.low <= candidate["prev"].close:
            touched = True
        if bar.low <= candidate["prev"].low:
            stopped = True
        max_high = max(max_high, bar.high)
    max_gain = None
    if touched and candidate["prev"].close > 0:
        max_gain = _round((max_high - candidate["prev"].close) / candidate["prev"].close * 100, 1)
    trade = _simulate_trade(candidate, bars, idx, day, symbol, row["name"])
    return {
        "code": symbol,
        "name": row["name"],
        "signalDate": day.isoformat(),
        "limitPrice": _round2(candidate["bar"].close),
        "startPrice": _round2(candidate["prev"].close),
        "prevLow": _round2(candidate["prev"].low),
        "volumeRatio": _round1(candidate["volumeRatio"]),
        "box40": candidate["boxPct"],
        "trend40": candidate["trend40"],
        "bias60": _round1(bias60),
        "touchedStart": touched,
        "maxGainPct": max_gain,
        "stopped": stopped,
        "entryDate": trade["entryDate"],
        "entryPrice": trade["entryPrice"],
        "exitDate": trade["exitDate"],
        "exitPrice": trade["exitPrice"],
        "exitReason": trade["exitReason"],
        "returnPct": trade["returnPct"],
        "holdDays": trade["holdDays"],
    }


def lookup_dates(db, day: date) -> list[dict]:
    meta = _market_meta()
    pool = _fetch_zt_pool(day)
    out: list[dict] = []
    for p in pool:
        if p["lbc"] != 1:
            continue
        if "ST" in (p.get("name") or "").upper():
            continue
        bars = fetch_bars(p["symbol"], 260)
        idx = _index_of_day(bars, day.isoformat())
        if idx < CONSOLIDATION_DAYS + 6:
            _pause()
            continue
        info = meta.get(p["symbol"])
        row = _to_lookup_row(p["symbol"], p.get("name") or None, info["floatShares"] if info else 0, bars, idx, day, db)
        _pause()
        if row:
            out.append(row)
    return out


def lookup_stock(code: str, day: date) -> dict | None:
    symbol = normalize_symbol(code)
    if not symbol:
        raise ValueError("代码格式应为 sh600000 / sz000001 / bj430047")
    bars = fetch_bars(symbol, 260)
    idx = _index_of_day(bars, day.isoformat())
    if idx < 0:
        raise ValueError("该日期没有交易数据（停牌或非交易日）")
    if idx < CONSOLIDATION_DAYS + 6:
        raise ValueError("该日期之前的历史数据不足，无法判断盘整")
    display_name = None
    quotes = short_quotes([symbol])
    if quotes and quotes[0].get("name"):
        display_name = str(quotes[0]["name"])
    info = _market_meta().get(symbol)
    return _to_lookup_row(symbol, display_name, info["floatShares"] if info else 0, bars, idx, day, None)


def expire_stale(db) -> int:
    rows = db.execute(select(ShortTrade)).scalars().all()
    changed = 0
    for row in rows:
        if row.status != "WATCHING":
            continue
        if not row.code or not row.signal_date or row.start_price is None:
            continue
        try:
            bars = fetch_bars(row.code, 300)
            idx = _index_of_day(bars, row.signal_date)
            if idx < 1:
                _pause()
                continue
            info = _market_meta().get(row.code)
            meta_row = {"symbol": row.code, "name": row.name, "close": bars[idx].close, "prevClose": bars[idx - 1].close, "floatShares": info["floatShares"] if info else 0}
            candidate = evaluate(meta_row, bars[: idx + 1], date.fromisoformat(row.signal_date))
            if candidate is None:
                row.status = "DROPPED"
                note = row.note or ""
                if "不再符合现行规则" not in note:
                    row.note = (note + "；" if note.strip() else "") + "按现行规则不再符合，已放弃"
                db.add(row)
                db.flush()
                db.commit()
                changed += 1
                _pause()
                continue
            if idx + ENTRY_WINDOW >= len(bars):
                _pause()
                continue
            touched = any(bars[i].low <= row.start_price for i in range(idx + 1, idx + ENTRY_WINDOW + 1))
            _pause()
            if touched:
                continue
            row.status = "DROPPED"
            note = row.note or ""
            if "超时未回踩" not in note:
                row.note = (note + "；" if note.strip() else "") + "7 个交易日内未回踩起涨点，已过期"
            db.add(row)
            db.flush()
            db.commit()
            changed += 1
        except Exception:
            continue
    return changed


def _scan_state() -> dict:
    return dict(_state["scan"])


def _run_scan(db) -> None:
    started = _state["scan"].get("startedAt")
    try:
        today = _today()
        limit_ups = _fetch_limit_ups()
        candidates: list[dict] = []
        for row in limit_ups:
            bars = fetch_bars(row["symbol"], CONSOLIDATION_DAYS + 20)
            candidate = evaluate(row, bars, today)
            if candidate:
                candidates.append(candidate)
            _pause()
        candidates.sort(key=lambda c: -c["volumeRatio"])
        added = 0
        for c in candidates:
            exists = db.execute(
                select(ShortTrade).where(ShortTrade.code == c["row"]["symbol"], ShortTrade.signal_date == c["bar"].day)
            ).scalars().first()
            if exists is not None:
                continue
            trade = ShortTrade(
                id=uuid7(),
                code=c["row"]["symbol"],
                name=c["row"]["name"],
                signal_date=c["bar"].day,
                limit_price=_round2(c["bar"].close),
                start_price=_round2(c["prev"].close),
                prev_low=_round2(c["prev"].low),
                status="WATCHING",
                source="AUTO",
                note=(
                    f"自动扫描：{CONSOLIDATION_DAYS}日箱体 {c['boxPct']:.1f}%、趋势 {c['trend40']:+.1f}%，"
                    f"放量 {c['volumeRatio']:.1f} 倍，突破平台 {c['platformHigh']:.2f}"
                ),
            )
            db.add(trade)
            db.flush()
            added += 1
        expired = expire_stale(db)
        _state["scan"] = {
            "running": False,
            "startedAt": started,
            "finishedAt": _now_ts(),
            "limitUp": len(limit_ups),
            "matched": len(candidates),
            "added": added,
            "message": f"涨停 {len(limit_ups)} 只，符合形态 {len(candidates)} 只，新增 {added} 只，过期清理 {expired} 只",
        }
        db.commit()
    except Exception as exc:
        db.rollback()
        _state["scan"] = {
            "running": False,
            "startedAt": started,
            "finishedAt": _now_ts(),
            "limitUp": _state["scan"].get("limitUp", 0),
            "matched": _state["scan"].get("matched", 0),
            "added": _state["scan"].get("added", 0),
            "message": f"扫描失败：{exc}",
        }


def _with_short_lock(name: str):
    with _executor_lock:
        lock = _locks.setdefault(name, threading.Lock())
        return lock


def start_scan_async(session_factory) -> dict:
    with _executor_lock:
        if _state["scan"].get("running"):
            return _scan_state()
        _state["scan"] = {
            "running": True,
            "startedAt": _now_ts(),
            "finishedAt": None,
            "limitUp": 0,
            "matched": 0,
            "added": 0,
            "message": "扫描中…",
        }

    def worker():
        with session_factory() as db:
            _run_scan(db)

    threading.Thread(target=worker, name="short-scan", daemon=True).start()
    return _scan_state()


def run_scan_now(session_factory) -> dict:
    with _executor_lock:
        if _state["scan"].get("running"):
            return _scan_state()
        _state["scan"] = {
            "running": True,
            "startedAt": _now_ts(),
            "finishedAt": None,
            "limitUp": 0,
            "matched": 0,
            "added": 0,
            "message": "扫描中…",
        }
    with session_factory() as db:
        _run_scan(db)
    return _scan_state()


def scan_status() -> dict:
    return _scan_state()


def backtest_status() -> dict:
    return dict(_state["backtest"])


def full_backtest_status() -> dict:
    return dict(_state["full"])


def start_backtest(session_factory, from_day: date, to_day: date) -> dict:
    with _executor_lock:
        if _state["backtest"].get("running"):
            return backtest_status()
        _state["backtest"] = {"running": True, "startedAt": _now_ts(), "finishedAt": None, "progress": 0, "total": 0, "message": "回测中…", "summary": None, "trades": []}

    def worker():
        with session_factory() as db:
            _run_backtest(db, from_day, to_day)

    threading.Thread(target=worker, name="short-backtest", daemon=True).start()
    return backtest_status()


def _run_backtest(db, from_day: date, to_day: date) -> None:
    started = _state["backtest"].get("startedAt")
    try:
        days = _trading_days_between(from_day, to_day)
        trades: list[dict] = []
        cache: dict[str, list[Bar]] = {}
        for idx, day_str in enumerate(days, start=1):
            day = date.fromisoformat(day_str)
            for p in _fetch_zt_pool(day):
                if p["lbc"] != 1 or "ST" in (p.get("name") or "").upper():
                    continue
                bars = cache.get(p["symbol"])
                if bars is None:
                    bars = _fetch_bars_range(db, p["symbol"], day - timedelta(days=120), to_day)
                    cache[p["symbol"]] = bars
                bar_idx = _index_of_day(bars, day_str)
                if bar_idx < CONSOLIDATION_DAYS + 6:
                    continue
                info = _market_meta().get(p["symbol"])
                row = {"symbol": p["symbol"], "name": p["name"], "close": bars[bar_idx].close, "prevClose": bars[bar_idx - 1].close, "floatShares": info["floatShares"] if info else 0}
                candidate = evaluate(row, bars[: bar_idx + 1], day)
                if candidate:
                    trades.append(_simulate_trade(candidate, bars, bar_idx, day, p["symbol"], p["name"]))
            _state["backtest"] = {"running": True, "startedAt": started, "finishedAt": None, "progress": idx, "total": len(days), "message": "回测中…", "summary": None, "trades": []}
            _pause()
        summary = _summarize(from_day, to_day, len(days), trades)
        trades.sort(key=lambda t: t["signalDate"], reverse=True)
        _state["backtest"] = {"running": False, "startedAt": started, "finishedAt": _now_ts(), "progress": len(days), "total": len(days), "message": "回测完成", "summary": summary, "trades": trades}
    except Exception as exc:
        _state["backtest"] = {"running": False, "startedAt": started, "finishedAt": _now_ts(), "progress": _state["backtest"].get("progress", 0), "total": _state["backtest"].get("total", 0), "message": f"回测失败：{exc}", "summary": None, "trades": []}


def start_full_backtest(session_factory, from_day: date, to_day: date, limit: int, codes: list[str]) -> dict:
    with _executor_lock:
        if _state["full"].get("running"):
            return full_backtest_status()
        _state["full"] = {"running": True, "startedAt": _now_ts(), "finishedAt": None, "processed": 0, "total": 0, "failed": 0, "message": "回测中…", "summary": None, "trades": []}

    def worker():
        with session_factory() as db:
            _run_full_backtest(db, from_day, to_day, limit, codes)

    threading.Thread(target=worker, name="short-full-backtest", daemon=True).start()
    return full_backtest_status()


def _run_full_backtest(db, from_day: date, to_day: date, limit: int, codes: list[str]) -> None:
    started = _state["full"].get("startedAt")
    try:
        meta = _market_meta()
        symbols: list[dict] = []
        if codes:
            for raw in codes:
                symbol = normalize_symbol(raw)
                if symbol:
                    info = meta.get(symbol)
                    symbols.append({"symbol": symbol, "name": info["name"] if info else symbol, "floatShares": info["floatShares"] if info else 0})
        else:
            symbols = _fetch_all_symbols()
            if limit > 0:
                symbols = symbols[:limit]
        total = len(symbols)
        _state["full"] = {"running": True, "startedAt": started, "finishedAt": None, "processed": 0, "total": total, "failed": 0, "message": "回测中…", "summary": None, "trades": []}
        all_trades: list[dict] = []
        failed = 0
        for idx, symbol in enumerate(symbols, start=1):
            try:
                bars = _fetch_bars_range(db, symbol["symbol"], from_day - timedelta(days=120), to_day)
                if not bars:
                    failed += 1
                else:
                    for i in range(CONSOLIDATION_DAYS + 5, len(bars)):
                        day_str = bars[i].day
                        if day_str < from_day.isoformat():
                            continue
                        if day_str > to_day.isoformat():
                            break
                        row = {"symbol": symbol["symbol"], "name": symbol["name"], "close": bars[i].close, "prevClose": bars[i - 1].close, "floatShares": symbol["floatShares"]}
                        candidate = evaluate(row, bars[: i + 1], date.fromisoformat(day_str))
                        if candidate:
                            trade = _simulate_trade(candidate, bars, i, date.fromisoformat(day_str), symbol["symbol"], symbol["name"])
                            if trade:
                                all_trades.append(trade)
            except Exception:
                failed += 1
            if idx % 100 == 0 or idx == total:
                _state["full"] = {"running": True, "startedAt": started, "finishedAt": None, "processed": idx, "total": total, "failed": failed, "message": "回测中…", "summary": None, "trades": []}
        days = len([b for b in fetch_bars("sh000001", 700) if from_day.isoformat() <= b.day <= to_day.isoformat()])
        summary = _summarize(from_day, to_day, days, all_trades)
        all_trades.sort(key=lambda t: t["signalDate"], reverse=True)
        if len(all_trades) > 2000:
            all_trades = all_trades[:2000]
        _state["full"] = {"running": False, "startedAt": started, "finishedAt": _now_ts(), "processed": total, "total": total, "failed": failed, "message": f"回测完成（{failed} 只行情获取失败）" if failed > 0 else "回测完成", "summary": summary, "trades": all_trades}
    except Exception as exc:
        _state["full"] = {"running": False, "startedAt": started, "finishedAt": _now_ts(), "processed": _state["full"].get("processed", 0), "total": _state["full"].get("total", 0), "failed": _state["full"].get("failed", 0), "message": f"回测失败：{exc}", "summary": None, "trades": []}


# ---------------- realtime signals ----------------


def _signals_stats(active: list[ShortTrade]) -> dict:
    today = _today().isoformat()
    out: dict[str, dict] = {}
    for t in active:
        if not t.signal_date or t.start_price is None or t.prev_low is None:
            continue
        url = (
            "https://quotes.sina.cn/cn/api/json_v2.php/CN_MarketDataService.getKLineData?"
            f"symbol={urllib.parse.quote(t.code or '', safe='')}&scale=240&ma=no&datalen=90"
        )
        body = _get(url, timeout=10.0)
        if not body:
            continue
        try:
            arr = _parse_bars_json(body)
            size = len(arr)
            idx = -1
            for i in range(size - 1, -1, -1):
                if arr[i].get("day") == t.signal_date:
                    idx = i
                    break
            if idx < 0:
                continue
            last_completed = size - 1
            while last_completed > idx and str(arr[last_completed].get("day") or "") == today:
                last_completed -= 1
            prev_close = _parse_num(arr[last_completed].get("close")) if last_completed > idx else 0
            touch_idx = -1
            for i in range(idx + 1, min(size - 1, idx + ENTRY_WINDOW) + 1):
                if _parse_num(arr[i].get("low")) <= (t.start_price or 0):
                    touch_idx = i
                    break
            yang = 0
            entry_price = 0.0
            protect_stop = t.prev_low or 0.0
            touched = False
            valid = False
            if touch_idx > 0:
                touched = True
                entry_price = min(_parse_num(arr[touch_idx].get("open")), t.start_price or 0)
                prev_close_entry = _parse_num(arr[touch_idx - 1].get("close"))
                open_entry = _parse_num(arr[touch_idx].get("open"))
                valid = True
                start = t.start_price or 0
                stop = t.prev_low or 0
                if start <= 0 or stop <= 0 or entry_price <= stop:
                    valid = False
                elif prev_close_entry > 0 and (open_entry / prev_close_entry - 1) * 100 < -2.7819:
                    valid = False
                elif t.limit_price and t.limit_price > 0 and (entry_price / t.limit_price - 1) * 100 < -11.7069:
                    valid = False
                elif (entry_price * 0.10) / (entry_price - stop) > 6.4333:
                    valid = False
                if valid:
                    max_high = 0.0
                    for i in range(touch_idx, size):
                        if str(arr[i].get("day") or "") > today:
                            continue
                        hi = _parse_num(arr[i].get("high"))
                        max_high = max(max_high, hi)
                        if _parse_num(arr[i].get("close")) > _parse_num(arr[i].get("open")):
                            yang += 1
                    if max_high >= entry_price * 1.08:
                        protect_stop = max(protect_stop, entry_price * 1.03)
            closes = [_parse_num(arr[i].get("close")) for i in range(max(0, size - 60), size)]
            ma60 = (sum(closes) / len(closes)) if closes else 0.0
            out[f"{t.code}@{t.signal_date}"] = {
                "touched": touched,
                "valid": valid,
                "entryPrice": entry_price,
                "yang": yang,
                "ma60": ma60,
                "prevClose": prev_close,
                "protectStop": protect_stop,
            }
        except Exception:
            continue
    return out


def signals(db) -> dict:
    active = [row for row in db.execute(select(ShortTrade)).scalars().all() if row.status == "WATCHING"]
    codes = [row.code for row in active if row.code]
    quotes = {q["code"]: q for q in short_quotes(codes)}
    stats = _signals_stats(active)
    alerts: list[dict] = []
    for t in active:
        q = quotes.get(t.code or "")
        if not q:
            continue
        price = float(q.get("price") or 0)
        if price <= 0 or t.start_price is None:
            continue
        stat = stats.get(f"{t.code}@{t.signal_date}")
        touched = bool(stat and stat["touched"])
        if not touched:
            if price <= t.start_price and stat:
                prev_close = stat["prevClose"]
                open_price = float(q.get("open") or 0) or price
                entry_price = min(open_price, t.start_price)
                stop = t.prev_low or 0
                ready = prev_close > 0 and entry_price > stop and stop > 0
                if ready and prev_close > 0 and (open_price / prev_close - 1) * 100 < -2.7819:
                    ready = False
                if ready and t.limit_price and t.limit_price > 0 and (entry_price / t.limit_price - 1) * 100 < -11.7069:
                    ready = False
                if ready and (entry_price * 0.10) / (entry_price - stop) > 6.4333:
                    ready = False
                if ready:
                    alerts.append(
                        {
                            "id": t.id,
                            "code": t.code,
                            "name": t.name,
                            "type": "BUY",
                            "level": "success",
                            "price": price,
                            "text": f"{t.name} 回到起涨点 {t.start_price:.2f}（现价 {price:.2f}），买点提示（尽量低一点）",
                        }
                    )
            continue
        if not stat["valid"] or stat["entryPrice"] <= 0:
            continue
        protect_stop = stat["protectStop"] if stat["protectStop"] > 0 else (t.prev_low or 0)
        if price <= protect_stop:
            label = "保护止盈位" if protect_stop > (t.prev_low or 0) + 0.001 else "止损位"
            alerts.append({"id": t.id, "code": t.code, "name": t.name, "type": "STOP", "level": "error", "price": price, "text": f"{t.name} 跌破{label} {protect_stop:.2f}（现价 {price:.2f}），按规则卖出"})
        elif price >= stat["entryPrice"] * 1.38:
            alerts.append({"id": t.id, "code": t.code, "name": t.name, "type": "SELL", "level": "warning", "price": price, "text": f"{t.name} 较买点 {(price - stat['entryPrice']) / stat['entryPrice'] * 100:+.1f}%，达到 +38% 目标，卖出剩余仓位"})
        elif price >= stat["entryPrice"] * 1.32:
            alerts.append({"id": t.id, "code": t.code, "name": t.name, "type": "SELL", "level": "warning", "price": price, "text": f"{t.name} 较买点 {(price - stat['entryPrice']) / stat['entryPrice'] * 100:+.1f}%，达到 +32% 目标，卖出一半仓位"})
        elif stat["ma60"] > 0:
            bias = (price - stat["ma60"]) / stat["ma60"] * 100
            if bias >= 30:
                alerts.append({"id": t.id, "code": t.code, "name": t.name, "type": "BIAS", "level": "warning", "price": price, "text": f"{t.name} 60 日乖离率 {bias:+.1f}%，处于高位，参考减仓"})
    return {"alerts": alerts, "updatedAt": _now_ts(), "quoted": len(quotes)}


def serialize_trade(row: ShortTrade) -> dict:
    from jt_workbench.util import audit_fields

    data = audit_fields(row)
    data.update(
        {
            "code": row.code,
            "name": row.name,
            "signalDate": row.signal_date,
            "limitPrice": row.limit_price,
            "startPrice": row.start_price,
            "prevLow": row.prev_low,
            "status": row.status,
            "source": row.source,
            "note": row.note,
        }
    )
    return data
