#!/usr/bin/env python3
"""Fetch and cache data for the 515450 dividend post-ex-date strategy.

Data sources (via akshare):
- Fund holdings: Eastmoney fund portfolio API
- ETF daily quotes and dividends: Sina
- Stock daily quotes (raw & qfq) and dividend history: Sina / Eastmoney
"""
from __future__ import annotations

import argparse
import time
from datetime import date
from pathlib import Path

import akshare as ak
import pandas as pd

DEFAULT_START = "20120101"
DEFAULT_END = date.today().strftime("%Y%m%d")
ETF_SYMBOL = "515450"


def _retry(fn, *, attempts: int = 4, sleep: float = 2.0, **kwargs):
    last_exc = None
    for i in range(attempts):
        try:
            return fn(**kwargs)
        except Exception as exc:  # noqa: BLE001
            last_exc = exc
            print(f"  retry {i + 1}/{attempts} {kwargs.get('symbol', '')}: {type(exc).__name__}: {str(exc)[:100]}")
            time.sleep(sleep * (i + 1))
    raise RuntimeError(f"failed after {attempts} attempts: {kwargs}") from last_exc


def _symbol(code: str) -> str:
    code = str(code).zfill(6)
    return ("sh" if code.startswith(("6", "5", "9")) else "sz") + code


def fetch_constituents(cache: Path, year: int | None = None, force: bool = False) -> pd.DataFrame:
    """Get the latest full portfolio holdings (semi-annual / annual report).

    Quarterly reports only disclose top-10 holdings; semi-annual and annual reports
    contain the full list. Prefer the latest quarter with at least 40 disclosed
    holdings above 0.1% of NAV.
    """
    path = cache / "constituents.csv"
    if path.exists() and not force:
        return pd.read_csv(path, dtype={"股票代码": str})

    year = year or date.today().year
    frames = []
    for y in range(year, year - 4, -1):
        try:
            df = _retry(ak.fund_portfolio_hold_em, symbol=ETF_SYMBOL, date=str(y))
        except Exception as exc:  # noqa: BLE001
            print(f"holdings year {y} failed: {exc}")
            continue
        if df is None or df.empty:
            continue
        df = df.copy()
        df["year"] = y
        frames.append(df)
        # Stop once we can identify a full report quarter.
        choices = []
        for quarter, group in df.groupby("季度"):
            g = group[pd.to_numeric(group["占净值比例"], errors="coerce").fillna(0) > 0.1]
            if len(g) >= 40:
                choices.append((quarter, g))
        if choices:
            break

    if not frames:
        raise RuntimeError("no holdings data fetched")

    all_df = pd.concat(frames, ignore_index=True)
    candidates = []
    for quarter, group in all_df.groupby("季度"):
        g = group[pd.to_numeric(group["占净值比例"], errors="coerce").fillna(0) > 0.1].copy()
        if len(g) < 40:
            continue
        # extract year and quarter number from e.g. '2026年2季度股票投资明细'
        import re

        m = re.search(r"(\d{4})年(\d)季度", str(quarter))
        order = (int(m.group(1)), int(m.group(2))) if m else (0, 0)
        candidates.append((order, quarter, g))

    if not candidates:
        raise RuntimeError("no full-report holdings quarter found (>=40 stocks)")

    _, quarter, chosen = max(candidates, key=lambda x: x[0])
    chosen = chosen[["股票代码", "股票名称", "占净值比例"]].copy()
    chosen["股票代码"] = chosen["股票代码"].astype(str).str.zfill(6)
    chosen = chosen.drop_duplicates("股票代码").reset_index(drop=True)
    chosen.to_csv(path, index=False)
    print(f"saved {path} ({len(chosen)} stocks, {quarter})")
    return chosen


def fetch_etf(cache: Path, start: str, end: str, force: bool = False) -> None:
    raw_path = cache / f"etf_{ETF_SYMBOL}_raw.csv"
    if not raw_path.exists() or force:
        df = _retry(ak.fund_etf_hist_sina, symbol="sh" + ETF_SYMBOL)
        df["date"] = pd.to_datetime(df["date"])
        df = df[(df["date"] >= pd.Timestamp(start)) & (df["date"] <= pd.Timestamp(end))]
        df.to_csv(raw_path, index=False)
        print(f"saved {raw_path} ({len(df)} rows)")

    div_path = cache / f"etf_{ETF_SYMBOL}_div.csv"
    if not div_path.exists() or force:
        df = _retry(ak.fund_etf_dividend_sina, symbol="sh" + ETF_SYMBOL)
        df = df.copy()
        df["date"] = pd.to_datetime(df["日期"])
        df["cum"] = pd.to_numeric(df["累计分红"], errors="coerce").fillna(0)
        df["dps"] = (df["cum"].diff().fillna(df["cum"].iloc[0])).round(6)
        df[["date", "cum", "dps"]].to_csv(div_path, index=False)
        print(f"saved {div_path} ({len(df)} distributions)")


def fetch_stocks(cache: Path, constituents: pd.DataFrame, start: str, end: str, force: bool = False) -> None:
    for idx, row in constituents.iterrows():
        code = str(row["股票代码"]).zfill(6)
        sym = _symbol(code)
        for kind, adjust in (("raw", ""), ("qfq", "qfq")):
            path = cache / f"{code}_{kind}.csv"
            if path.exists() and not force and path.stat().st_size > 100:
                continue
            try:
                df = _retry(ak.stock_zh_a_daily, symbol=sym, start_date=start, end_date=end, adjust=adjust)
                df.to_csv(path, index=False)
                time.sleep(0.2)
            except Exception as exc:  # noqa: BLE001
                print(f"  ERROR history {code} {kind}: {exc}")

        div_path = cache / f"{code}_div.csv"
        if not div_path.exists() or force or div_path.stat().st_size <= 50:
            try:
                df = _retry(ak.stock_history_dividend_detail, symbol=code, indicator="分红")
                df.to_csv(div_path, index=False)
                time.sleep(0.2)
            except Exception as exc:  # noqa: BLE001
                print(f"  ERROR dividend {code}: {exc}")

        if idx % 10 == 0:
            print(f"progress {idx}/{len(constituents)} {code} {row['股票名称']}")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache", type=Path, default=Path(__file__).parent / "cache")
    parser.add_argument("--start", default=DEFAULT_START)
    parser.add_argument("--end", default=DEFAULT_END)
    parser.add_argument("--holdings-year", type=int, default=None)
    parser.add_argument("--force", action="store_true")
    args = parser.parse_args()

    args.cache.mkdir(parents=True, exist_ok=True)
    constituents = fetch_constituents(args.cache, args.holdings_year, args.force)
    fetch_etf(args.cache, args.start, args.end, args.force)
    fetch_stocks(args.cache, constituents, args.start, args.end, args.force)
    print("done")


if __name__ == "__main__":
    main()
