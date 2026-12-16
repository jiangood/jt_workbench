#!/usr/bin/env python3
"""Backtest: buy 515450 constituents after ex-dividend, hold for mean reversion.

Strategy (base case):
1. Universe: full holdings of 515450 from the latest semi-annual/annual report.
2. Event: for each implemented cash dividend (no stock bonus/transfer), compute
   dividend yield = dividend per share / previous close before ex-date.
3. Filter: dividend yield >= --min-dy (default 5%).
4. Entry: next trading day's open (or ex-date close if --entry-mode ex_close).
5. Portfolio: max --max-pos concurrent positions, each 1/max-pos of equity.
6. Exit: after --max-hold trading days at close (optional fill target / stop loss).
7. Cost: --cost one-way (default 0.15%).
8. Optional blend: --mode blend mixes event sleeve with 515450 total-return ETF.
"""
from __future__ import annotations

import argparse
import json
import math
from dataclasses import dataclass
from pathlib import Path

import numpy as np
import pandas as pd


@dataclass
class Dataset:
    constituents: pd.DataFrame
    raws: dict[str, pd.DataFrame]
    qfqs: dict[str, pd.DataFrame]
    events: pd.DataFrame
    etf: pd.DataFrame
    etf_tr: pd.Series
    all_dates: list[pd.Timestamp]


def _load_csv(path: Path, date_col: str | None = "date") -> pd.DataFrame:
    df = pd.read_csv(path)
    if date_col and date_col in df.columns:
        df[date_col] = pd.to_datetime(df[date_col])
    return df


def load_dataset(cache: Path) -> Dataset:
    constituents = pd.read_csv(cache / "constituents.csv", dtype={"股票代码": str})
    constituents["股票代码"] = constituents["股票代码"].str.zfill(6)

    raw_dir = cache
    raws: dict[str, pd.DataFrame] = {}
    qfqs: dict[str, pd.DataFrame] = {}
    events = []

    for _, row in constituents.iterrows():
        code = row["股票代码"]
        name = row["股票名称"]
        raw = _load_csv(raw_dir / f"{code}_raw.csv").sort_values("date").set_index("date")
        qfq = _load_csv(raw_dir / f"{code}_qfq.csv").sort_values("date").set_index("date")
        raws[code] = raw
        qfqs[code] = qfq

        div_path = cache / f"{code}_div.csv"
        if not div_path.exists():
            continue
        div = pd.read_csv(div_path)
        for col in ("除权除息日", "股权登记日", "公告日期"):
            if col in div.columns:
                div[col] = pd.to_datetime(div[col], errors="coerce")
        div = div[div["除权除息日"].notna()].copy()
        div = div[div["进度"].astype(str).str.strip() == "实施"]

        for _, d in div.iterrows():
            ex_dt = d["除权除息日"]
            dps = pd.to_numeric(d.get("派息", 0), errors="coerce")
            dps = 0.0 if pd.isna(dps) else float(dps) / 10.0
            bonus = pd.to_numeric(d.get("送股", 0), errors="coerce")
            transfer = pd.to_numeric(d.get("转增", 0), errors="coerce")
            bonus = 0.0 if pd.isna(bonus) else float(bonus)
            transfer = 0.0 if pd.isna(transfer) else float(transfer)
            if dps <= 0 or bonus > 0 or transfer > 0:
                continue
            prior = raw[raw.index < ex_dt]
            if prior.empty:
                continue
            pre_date = prior.index[-1]
            pre_close = float(prior.iloc[-1]["close"])
            ex_rows = raw[raw.index >= ex_dt]
            if ex_rows.empty:
                continue
            ex_date = ex_rows.index[0]
            if ex_date not in qfq.index:
                continue
            events.append(
                dict(
                    code=code,
                    name=name,
                    ex_date=ex_date,
                    pre_date=pre_date,
                    pre_close=pre_close,
                    dps=dps,
                    dy=dps / pre_close,
                    ex_open=float(ex_rows.iloc[0]["open"]),
                    ex_close=float(ex_rows.iloc[0]["close"]),
                )
            )

    ev = pd.DataFrame(events).sort_values("ex_date").reset_index(drop=True)
    all_dates = sorted(set().union(*[set(df.index) for df in raws.values()], set(ev["ex_date"]) if not ev.empty else set()))
    date_index = {d: i for i, d in enumerate(all_dates)}
    next_dates = []
    for d in ev["ex_date"]:
        i = date_index[d]
        next_dates.append(all_dates[i + 1] if i + 1 < len(all_dates) else pd.NaT)
    ev["next_date"] = next_dates
    for idx, row in ev.iterrows():
        nd = row["next_date"]
        if pd.notna(nd) and nd in qfqs[row.code].index and nd in raws[row.code].index:
            ev.loc[idx, "entry_next_open_qfq"] = float(qfqs[row.code].loc[nd, "open"])
            ev.loc[idx, "entry_next_open_raw"] = float(raws[row.code].loc[nd, "open"])
        else:
            ev.loc[idx, "entry_next_open_qfq"] = np.nan
            ev.loc[idx, "entry_next_open_raw"] = np.nan

    etf = _load_csv(cache / "etf_515450_raw.csv").sort_values("date").set_index("date")
    div_path = cache / "etf_515450_div.csv"
    divs = pd.read_csv(div_path)
    if "date" in divs.columns:
        divs["date"] = pd.to_datetime(divs["date"])
    elif "日期" in divs.columns:
        divs["date"] = pd.to_datetime(divs["日期"])
    else:
        raise ValueError("etf dividend file needs date/日期 column")
    if "dps" not in divs.columns:
        divs["cum"] = pd.to_numeric(divs["累计分红"], errors="coerce").fillna(0)
        divs["dps"] = divs["cum"].diff().fillna(divs["cum"].iloc[0])
    div_map = dict(zip(divs["date"], divs["dps"]))

    tr_values = []
    idx = 1.0
    prev_close = None
    for d, row in etf.iterrows():
        if prev_close is not None:
            idx = idx * (float(row["close"]) + float(div_map.get(d, 0.0))) / prev_close
        tr_values.append(idx)
        prev_close = float(row["close"])
    etf["tr"] = tr_values

    return Dataset(constituents, raws, qfqs, ev, etf, etf["tr"], all_dates)


def _last_close(q: pd.DataFrame, d: pd.Timestamp) -> float:
    if d in q.index:
        return float(q.loc[d, "close"])
    sub = q.loc[:d]
    if sub.empty:
        return np.nan
    return float(sub.iloc[-1]["close"])


def simulate_event(ds: Dataset, args: argparse.Namespace) -> tuple[pd.DataFrame, pd.DataFrame, dict]:
    start = pd.Timestamp(args.start)
    end = pd.Timestamp(args.end) if args.end else ds.all_dates[-1]
    dates = [d for d in ds.all_dates if start <= d <= end]
    if not dates:
        raise ValueError("no trading days in requested range")

    evs = ds.events[
        (ds.events["ex_date"] >= start - pd.Timedelta(days=10)) & (ds.events["ex_date"] <= end)
    ].copy()
    evs = evs[(evs["dy"] >= args.min_dy) & (evs["dy"] < args.max_dy)]
    evs["entry_day"] = evs["ex_date"] if args.entry_mode == "ex_close" else evs["next_date"]
    evs = evs.dropna(subset=["entry_day"])

    signals: dict[pd.Timestamp, list] = {}
    for _, e in evs.iterrows():
        if e["entry_day"] < start or e["entry_day"] > end:
            continue
        if args.entry_mode == "next_open" and not np.isfinite(e.get("entry_next_open_qfq", np.nan)):
            continue
        signals.setdefault(e["entry_day"], []).append(e)

    cash = float(args.initial)
    positions: list[dict] = []
    nav_rows = []
    trades = []

    for di, d in enumerate(dates):
        # 1) exits at close
        still = []
        for p in positions:
            code = p["code"]
            q = ds.qfqs[code]
            raw = ds.raws[code]
            if d not in q.index or d not in raw.index:
                still.append(p)
                continue
            p["days"] += 1
            raw_close = float(raw.loc[d, "close"])
            q_close = float(q.loc[d, "close"])
            exit_q = None
            reason = None
            if args.use_target and raw_close >= p["target_raw"]:
                exit_q = q_close
                reason = "target"
            elif args.stop_loss is not None and raw_close <= p["entry_raw"] * (1 - args.stop_loss):
                exit_q = q_close
                reason = "stop"
            elif p["days"] >= args.max_hold:
                exit_q = q_close
                reason = "time"
            if exit_q is not None:
                proceeds = p["units"] * exit_q * (1 - args.cost)
                cash += proceeds
                trades.append(
                    dict(
                        code=code,
                        name=p["name"],
                        entry_date=p["entry_date"],
                        exit_date=d,
                        days=p["days"],
                        reason=reason,
                        dy=p["dy"],
                        pnl=proceeds / p["alloc"] - 1,
                    )
                )
            else:
                still.append(p)
        positions = still

        # 2) entries
        if d in signals:
            # Size with information available before entry: previous close for next-open entries.
            if args.entry_mode == "next_open":
                prev_d = dates[di - 1] if di > 0 else None
                equity_base = cash
                if prev_d is not None:
                    for p in positions:
                        px = _last_close(ds.qfqs[p["code"]], prev_d)
                        if np.isfinite(px):
                            equity_base += p["units"] * px
            else:
                equity_base = cash
                for p in positions:
                    px = _last_close(ds.qfqs[p["code"]], d)
                    if np.isfinite(px):
                        equity_base += p["units"] * px

            candidates = sorted(signals[d], key=lambda x: (-float(x["dy"]), x["code"]))
            for e in candidates:
                if len(positions) >= args.max_pos:
                    break
                code = e["code"]
                if any(p["code"] == code for p in positions):
                    continue
                if args.entry_mode == "ex_close":
                    if d not in ds.qfqs[code].index:
                        continue
                    entry_q = float(ds.qfqs[code].loc[d, "close"])
                    entry_raw = float(ds.raws[code].loc[d, "close"])
                else:
                    entry_q = float(e["entry_next_open_qfq"])
                    entry_raw = float(e["entry_next_open_raw"])
                if not np.isfinite(entry_q) or entry_q <= 0:
                    continue
                alloc = min(equity_base / args.max_pos, cash)
                if alloc < args.initial * 0.001:
                    continue
                units = alloc * (1 - args.cost) / entry_q
                cash -= alloc
                positions.append(
                    dict(
                        code=code,
                        name=e["name"],
                        entry_date=d,
                        entry_raw=entry_raw,
                        units=units,
                        target_raw=float(e["pre_close"]),
                        days=0,
                        dy=float(e["dy"]),
                        alloc=alloc,
                    )
                )

        # 3) mark to market
        equity = cash
        for p in positions:
            px = _last_close(ds.qfqs[p["code"]], d)
            if np.isfinite(px):
                equity += p["units"] * px
        nav_rows.append(dict(date=d, equity=equity, cash=cash, npos=len(positions)))

    nav = pd.DataFrame(nav_rows).set_index("date")
    nav["ret"] = nav["equity"].pct_change().fillna(0.0)
    trades_df = pd.DataFrame(trades)
    metrics = _metrics(nav, float(args.initial), trades_df)
    metrics.update(
        dict(
            mode="event",
            start=str(nav.index[0].date()),
            end=str(nav.index[-1].date()),
            min_dy=args.min_dy,
            max_hold=args.max_hold,
            max_pos=args.max_pos,
            entry_mode=args.entry_mode,
            cost=args.cost,
            use_target=args.use_target,
            stop_loss=args.stop_loss,
        )
    )
    return nav, trades_df, metrics


def _metrics(nav: pd.DataFrame, initial: float, trades: pd.DataFrame | None = None) -> dict:
    eq = nav["equity"].astype(float)
    ret = eq.pct_change().fillna(0.0)
    first, last = eq.index[0], eq.index[-1]
    years = (last - first).days / 365.25
    total = float(eq.iloc[-1] / initial - 1)
    cagr = float((eq.iloc[-1] / initial) ** (1 / years) - 1) if years > 0 else np.nan
    dd = float((eq / eq.cummax() - 1).min())
    std = float(ret.std())
    sharpe = float(ret.mean() / std * np.sqrt(252)) if std > 0 else np.nan
    calmar = float(cagr / abs(dd)) if dd < 0 else np.nan
    out = dict(
        initial=initial,
        final=float(eq.iloc[-1]),
        total_return=total,
        cagr=cagr,
        max_drawdown=dd,
        sharpe=sharpe,
        calmar=calmar,
        annual_vol=float(std * np.sqrt(252)),
        years=years,
    )
    if trades is not None and not trades.empty:
        out.update(
            trades=int(len(trades)),
            win_rate=float((trades["pnl"] > 0).mean()),
            avg_trade_pnl=float(trades["pnl"].mean()),
            avg_hold_days=float(trades["days"].mean()),
        )
    else:
        out.update(trades=0, win_rate=np.nan, avg_trade_pnl=np.nan, avg_hold_days=np.nan)
    return out


def simulate_blend(ds: Dataset, event_nav: pd.DataFrame, args: argparse.Namespace) -> tuple[pd.DataFrame, dict]:
    start = pd.Timestamp(args.blend_start) if args.blend_start else pd.Timestamp(args.start)
    end = pd.Timestamp(args.end) if args.end else ds.all_dates[-1]
    start = max(start, ds.etf_tr.index[0])
    common = event_nav.index.intersection(ds.etf_tr.loc[start:end].index)
    if len(common) < 2:
        raise ValueError("not enough overlapping dates for blend")

    sleeve_series = event_nav.loc[common, "equity"].astype(float)
    sleeve_nav = sleeve_series / float(sleeve_series.iloc[0])
    etf_nav = ds.etf_tr.loc[common].astype(float) / float(ds.etf_tr.loc[common].iloc[0])
    w = float(args.sleeve_weight)
    blend_eq = float(args.initial) * (w * sleeve_nav + (1 - w) * etf_nav)
    bench_eq = float(args.initial) * etf_nav
    nav = pd.DataFrame(
        dict(
            equity=blend_eq,
            sleeve_weight=w,
            etf_benchmark=bench_eq,
            sleeve=float(args.initial) * sleeve_nav,
        )
    )
    nav["ret"] = nav["equity"].pct_change().fillna(0.0)
    metrics = _metrics(nav, float(args.initial))
    metrics.update(
        dict(
            mode="blend",
            start=str(common[0].date()),
            end=str(common[-1].date()),
            sleeve_weight=w,
            etf_total_return=float(bench_eq.iloc[-1] / args.initial - 1),
            etf_cagr=float((bench_eq.iloc[-1] / args.initial) ** (365.25 / (common[-1] - common[0]).days) - 1),
        )
    )
    return nav, metrics


def yearly_returns(nav: pd.DataFrame, initial: float) -> pd.DataFrame:
    eq = nav["equity"]
    years = sorted(eq.index.year.unique())
    rows = []
    prev_val = initial
    for y in years:
        y_eq = eq[eq.index.year == y]
        val = float(y_eq.iloc[-1])
        rows.append(dict(year=int(y), return_pct=(val / prev_val - 1) * 100, end_equity=val))
        prev_val = val
    return pd.DataFrame(rows)


def print_summary(metrics: dict) -> None:
    print(
        f"[{metrics.get('mode','?')}] {metrics.get('start')} ~ {metrics.get('end')} | "
        f"total={metrics['total_return']*100:.2f}% | CAGR={metrics['cagr']*100:.2f}% | "
        f"maxDD={metrics['max_drawdown']*100:.2f}% | Sharpe={metrics['sharpe']:.2f} | "
        f"trades={metrics.get('trades')} | win={metrics.get('win_rate', float('nan'))*100:.1f}%"
    )


def _clean_json(obj):
    if isinstance(obj, dict):
        return {k: _clean_json(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [_clean_json(v) for v in obj]
    if isinstance(obj, float) and (math.isnan(obj) or math.isinf(obj)):
        return None
    return obj


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--cache", type=Path, default=Path(__file__).parent / "cache")
    parser.add_argument("--out", type=Path, default=Path(__file__).parent / "output")
    parser.add_argument("--start", default="2013-01-01")
    parser.add_argument("--end", default=None)
    parser.add_argument("--initial", type=float, default=100000.0)
    parser.add_argument("--min-dy", type=float, default=0.05)
    parser.add_argument("--max-dy", type=float, default=1.0)
    parser.add_argument("--max-hold", type=int, default=250)
    parser.add_argument("--max-pos", type=int, default=5)
    parser.add_argument("--cost", type=float, default=0.0015, help="one-way transaction cost rate")
    parser.add_argument("--entry-mode", choices=["next_open", "ex_close"], default="next_open")
    parser.add_argument("--use-target", action="store_true", help="exit when price fills ex-dividend gap")
    parser.add_argument("--stop-loss", type=float, default=None, help="e.g. 0.08 for 8%% stop loss")
    parser.add_argument("--mode", choices=["event", "blend", "both"], default="both")
    parser.add_argument("--sleeve-weight", type=float, default=0.3)
    parser.add_argument("--blend-start", default=None)
    args = parser.parse_args()

    ds = load_dataset(args.cache)
    args.out.mkdir(parents=True, exist_ok=True)
    summary = {}

    event_nav = None
    if args.mode in ("event", "blend", "both"):
        event_nav, trades, event_metrics = simulate_event(ds, args)
        summary["event"] = event_metrics
        event_nav.to_csv(args.out / "equity_event.csv")
        trades.to_csv(args.out / "trades_event.csv", index=False)
        yearly_returns(event_nav, args.initial).to_csv(args.out / "yearly_event.csv", index=False)
        print_summary(event_metrics)

    if args.mode in ("blend", "both"):
        assert event_nav is not None
        # If event started before requested blend start, still need a fresh event run from blend start?
        # event_nav only holds from args.start; common intersection handles it.
        if args.blend_start:
            # Re-run sleeve from blend start so sleeve starts at initial value at blend start.
            blend_args = argparse.Namespace(**vars(args))
            blend_args.start = args.blend_start
            event_nav_b, _, _ = simulate_event(ds, blend_args)
        else:
            event_nav_b = event_nav
        blend_nav, blend_metrics = simulate_blend(ds, event_nav_b, args)
        summary["blend"] = blend_metrics
        blend_nav.to_csv(args.out / "equity_blend.csv")
        yearly_returns(blend_nav, args.initial).to_csv(args.out / "yearly_blend.csv", index=False)
        print_summary(blend_metrics)
        print(f"  ETF benchmark total={blend_metrics['etf_total_return']*100:.2f}% CAGR={blend_metrics['etf_cagr']*100:.2f}%")

    with open(args.out / "summary.json", "w", encoding="utf-8") as f:
        json.dump(_clean_json(summary), f, ensure_ascii=False, indent=2, allow_nan=False)
    print(f"saved outputs to {args.out}")


if __name__ == "__main__":
    main()
