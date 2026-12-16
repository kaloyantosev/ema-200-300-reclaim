"""Scan US stocks (Market Cap >= $500M) for EMA 65 & 300 crosses filtered by TMEO <= 40.

Timeframes: 1H, 4H (regular US session 09:30-13:30 & 13:30-16:00 ET), Daily (1D).
Two signal buckets per timeframe (6 boxes total):
  - both:       Close crossed above BOTH EMA 65 and EMA 300 (today or this week)
  - ema65_only: Close crossed above EMA 65 only (still <= EMA 300, today or this week)
Overbought filter (TMEO Pine Script, lookback=20, signal_smooth=5):
  - Reject any cross where tmeo_line > 40 on the cross bar.

Usage:
  python scripts/scan_ema_tmeo.py [out_json] [max_tickers]
  python scripts/scan_ema_tmeo.py --test
"""
import datetime as dt
import json
import pathlib
import re
import sys
import time
import warnings

import numpy as np
import pandas as pd
import requests
import yfinance as yf

warnings.filterwarnings("ignore")

MIN_MCAP = 500_000_000
MIN_BARS = 305  # EMA 300 warmup + buffer
TMEO_LOOKBACK = 20
TMEO_SMOOTH = 5
TMEO_MAX = 40.0
NAS_URL = "https://api.nasdaq.com/api/screener/stocks?tableonly=true&limit=10000&download=true"


def fetch_universe(min_mcap: float = MIN_MCAP) -> list[dict]:
    r = requests.get(
        NAS_URL,
        headers={"User-Agent": "Mozilla/5.0", "Accept": "application/json"},
        timeout=45,
    )
    r.raise_for_status()
    rows = r.json()["data"]["rows"]
    out = []
    seen = set()
    for row in rows:
        raw_sym = (row.get("symbol") or "").strip()
        if not raw_sym or "^" in raw_sym or " " in raw_sym:
            continue
        sym = raw_sym.replace("/", "-")
        if not re.fullmatch(r"[A-Z]{1,5}(-[A-Z])?", sym) or sym in seen:
            continue
        mc_str = str(row.get("marketCap") or "").replace(",", "").strip()
        try:
            mc = float(mc_str)
        except ValueError:
            continue
        if mc < min_mcap:
            continue
        seen.add(sym)
        name = re.sub(
            r"\s+(Common Stock|Ordinary Shares|Class [A-Z].*)$",
            "",
            (row.get("name") or sym).strip(),
            flags=re.I,
        ).strip()
        out.append({
            "t": sym,
            "n": name or sym,
            "mc": round(mc / 1_000_000, 1),  # $M
            "sec": (row.get("sector") or "Other").strip() or "Other",
        })
    # Largest market cap first
    out.sort(key=lambda x: -x["mc"])
    return out


def compute_ema(close: np.ndarray, span: int) -> np.ndarray:
    return pd.Series(close).ewm(span=span, adjust=False).mean().to_numpy(dtype=float)


def compute_tmeo(close: np.ndarray, lookback: int = TMEO_LOOKBACK, smooth: int = TMEO_SMOOTH) -> np.ndarray:
    """Exact translation of Pine Script TMEO (Trend Maturity Line)."""
    n = len(close)
    out = np.full(n, np.nan, dtype=float)
    if n <= lookback + smooth:
        return out
    diffs = np.empty(n, dtype=float)
    diffs[0] = 0.0
    diffs[1:] = np.abs(close[1:] - close[:-1])
    csum = np.cumsum(diffs)

    eff = np.full(n, np.nan, dtype=float)
    net = close[lookback:] - close[:-lookback]
    path = csum[lookback:] - csum[:-lookback]
    eff[lookback:] = np.where(path > 0.0, (net / path) * 100.0, 0.0)

    weights = np.arange(1, smooth + 1, dtype=float)
    weights /= weights.sum()
    # Rolling WMA over eff[lookback:]
    valid_eff = eff[lookback:]
    if len(valid_eff) >= smooth:
        windows = np.lib.stride_tricks.sliding_window_view(valid_eff, smooth)
        out[lookback + smooth - 1 :] = windows @ weights
    return out


def resample_4h_us(df_1h: pd.DataFrame) -> pd.DataFrame:
    """Resample 1H US equity bars into TradingView-aligned 4H regular-session bars.
    Session 0: 09:30-13:30 ET (hour < 13); Session 1: 13:30-16:00 ET (hour >= 13).
    """
    idx = df_1h.index
    if idx.tz is None:
        idx_et = idx.tz_localize("UTC").tz_convert("America/New_York")
    else:
        idx_et = idx.tz_convert("America/New_York")
    work = df_1h.copy()
    work.index = idx_et
    # Keep regular trading hours (09:00..16:00 ET)
    work = work[(work.index.hour >= 9) & (work.index.hour < 16)]
    if work.empty:
        return work
    key_date = work.index.date
    key_half = np.where(work.index.hour < 13, 0, 1)
    work = work.assign(_d=key_date, _h=key_half, _ts=work.index)
    agg = work.groupby(["_d", "_h"], sort=True).agg(
        Open=("Open", "first"),
        High=("High", "max"),
        Low=("Low", "min"),
        Close=("Close", "last"),
        _ts=("_ts", "first"),
    )
    return agg.set_index("_ts")


def detect_signals(
    df: pd.DataFrame,
    tf: str,
    latest_date: dt.date,
    week_start: dt.date,
) -> tuple[dict | None, dict | None, int, int]:
    """Return (both_sig, ema65_only_sig, filtered_both, filtered_65) for a single ticker+timeframe."""
    if df is None or len(df) < MIN_BARS:
        return None, None, 0, 0
    close = df["Close"].to_numpy(dtype=float)
    if np.isnan(close).any() or (close <= 0).any():
        return None, None, 0, 0

    e65 = compute_ema(close, 65)
    e300 = compute_ema(close, 300)
    tmeo = compute_tmeo(close)

    idx = df.index
    if tf in ("1h", "4h"):
        idx_et = idx.tz_convert("America/New_York") if idx.tz is not None else idx.tz_localize("UTC").tz_convert("America/New_York")
        bar_dates = idx_et.date
        fmt_ts = lambda i: idx_et[i].strftime("%Y-%m-%d %H:%M")
    else:
        bar_dates = idx.date
        fmt_ts = lambda i: idx[i].strftime("%Y-%m-%d")

    both_sig = None
    only65_sig = None
    filt_both = 0
    filt_65 = 0

    n = len(close)
    last_close = float(close[-1])
    last_tmeo = round(float(tmeo[-1]), 2) if not np.isnan(tmeo[-1]) else None
    last_e65 = round(float(e65[-1]), 2)
    last_e300 = round(float(e300[-1]), 2)

    # Scan bars in this week (from earliest to latest so the latest valid cross wins)
    start_i = max(MIN_BARS - 1, 1)
    for i in range(start_i, n):
        d = bar_dates[i]
        if d < week_start:
            continue
        c_now, c_prev = close[i], close[i - 1]
        a_now, a_prev = e65[i], e65[i - 1]
        b_now, b_prev = e300[i], e300[i - 1]
        tm = tmeo[i]
        if np.isnan(tm):
            continue

        above_both_now = (c_now > a_now) and (c_now > b_now)
        above_both_prev = (c_prev > a_prev) and (c_prev > b_prev)
        crossed_both = above_both_now and (not above_both_prev)

        crossed_65_only = (c_now > a_now) and (c_prev <= a_prev) and (c_now <= b_now)

        if crossed_both:
            if tm > TMEO_MAX:
                filt_both += 1
            else:
                both_sig = {
                    "at": fmt_ts(i),
                    "today": bool(d == latest_date),
                    "tmeo": round(float(tm), 2),
                    "tmeoNow": last_tmeo,
                    "p": round(last_close, 2),
                    "e65": last_e65,
                    "e300": last_e300,
                    "stillAbove": bool(last_close > e65[-1] and last_close > e300[-1]),
                }
        elif crossed_65_only:
            if tm > TMEO_MAX:
                filt_65 += 1
            else:
                only65_sig = {
                    "at": fmt_ts(i),
                    "today": bool(d == latest_date),
                    "tmeo": round(float(tm), 2),
                    "tmeoNow": last_tmeo,
                    "p": round(last_close, 2),
                    "e65": last_e65,
                    "e300": last_e300,
                    "stillAbove": bool(last_close > e65[-1]),
                }

    return both_sig, only65_sig, filt_both, filt_65


def extract_sub(df: pd.DataFrame, ticker: str, multi: bool, lvl0: set, batch_len: int) -> pd.DataFrame | None:
    if multi:
        if ticker not in lvl0:
            return None
        sub = df[ticker]
    else:
        if batch_len != 1:
            return None
        sub = df
    sub = sub.dropna(subset=["Open", "High", "Low", "Close"])
    sub = sub[(sub[["Open", "High", "Low", "Close"]] > 0).all(axis=1)]
    return sub if not sub.empty else None


def download_batch(batch: list[str], period: str, interval: str) -> pd.DataFrame | None:
    for attempt in range(3):
        try:
            df = yf.download(
                batch,
                period=period,
                interval=interval,
                auto_adjust=True,
                group_by="ticker",
                progress=False,
                threads=True,
            )
            if df is not None and not df.empty:
                return df
        except Exception as e:
            print(f"  retry {attempt + 1} ({interval}): {e}", flush=True)
            time.sleep(5)
    return None


def self_test() -> None:
    """Verify TMEO math against Pine Script reference loop and check cross + overbought filter."""
    rng = np.random.default_rng(42)
    close = 100.0 + np.cumsum(rng.normal(0.05, 1.0, 400))
    tmeo_vec = compute_tmeo(close, 20, 5)

    # Brute-force Pine Script translation
    eff_ref = np.full(len(close), np.nan)
    for i in range(20, len(close)):
        net = close[i] - close[i - 20]
        path = sum(abs(close[i - k] - close[i - k - 1]) for k in range(20))
        eff_ref[i] = (net / path) * 100.0 if path > 0 else 0.0
    tmeo_ref = np.full(len(close), np.nan)
    for i in range(24, len(close)):
        tmeo_ref[i] = (
            1 * eff_ref[i - 4] + 2 * eff_ref[i - 3] + 3 * eff_ref[i - 2]
            + 4 * eff_ref[i - 1] + 5 * eff_ref[i]
        ) / 15.0
    max_diff = np.nanmax(np.abs(tmeo_vec[24:] - tmeo_ref[24:]))
    assert max_diff < 1e-10, f"TMEO mismatch: {max_diff}"

    # Verify overbought rejection: straight monotonic rally -> TMEO = 100 > 40 -> must reject
    dates = pd.bdate_range("2025-01-01", periods=350)
    rally = np.concatenate([np.full(320, 50.0), np.linspace(50.0, 120.0, 30)])
    df_rally = pd.DataFrame({"Open": rally, "High": rally, "Low": rally, "Close": rally}, index=dates)
    b_sig, o_sig, fb, f65 = detect_signals(df_rally, "1d", dates[-1].date(), dates[-5].date())
    assert b_sig is None and o_sig is None, "Overbought cross should be rejected"

    # Verify choppy cross where TMEO <= 40 is accepted
    base = np.full(350, 100.0)
    base[:300] = 110.0  # EMA 300 > 100
    base[300:345] = 95.0  # Pull EMA 65 down
    # Choppy zig-zag so efficiency stays low (<= 40), then pop just above EMA 65 while still < EMA 300
    for k in range(320, 349):
        base[k] = 95.0 + (2.5 if k % 2 == 0 else -2.5)
    base[349] = 101.0
    df_chop = pd.DataFrame({"Open": base, "High": base, "Low": base, "Close": base}, index=dates)
    b_sig2, o_sig2, _, _ = detect_signals(df_chop, "1d", dates[-1].date(), dates[-5].date())
    assert o_sig2 is not None and o_sig2["tmeo"] <= 40.0, f"Expected valid 65-only signal, got {o_sig2}"
    print(f"self_test OK (max TMEO diff={max_diff:.2e}, choppy 65-only TMEO={o_sig2['tmeo']})")


def main() -> None:
    if "--test" in sys.argv:
        self_test()
        return

    out_path = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else "screener_data.json")
    limit = int(sys.argv[2]) if len(sys.argv) > 2 else None

    t0 = time.time()
    universe = fetch_universe(MIN_MCAP)
    if limit:
        universe = universe[:limit]
    print(f"Universe: {len(universe)} stocks >= $500M market cap", flush=True)

    # Determine latest US trading date using SPY daily
    spy = download_batch(["SPY"], period="15d", interval="1d")
    if spy is None or spy.empty:
        sys.exit("Failed to fetch SPY to determine latest US trading date")
    latest_date = spy.index[-1].date()
    week_start = latest_date - dt.timedelta(days=latest_date.weekday())
    print(f"Window: week_start={week_start}, latest_date={latest_date}", flush=True)

    boxes = {
        "both": {"1h": [], "4h": [], "1d": []},
        "ema65_only": {"1h": [], "4h": [], "1d": []},
    }
    filtered_counts = {
        "both": {"1h": 0, "4h": 0, "1d": 0},
        "ema65_only": {"1h": 0, "4h": 0, "1d": 0},
    }
    scanned = {"1h": 0, "4h": 0, "1d": 0}
    day_chg: dict[str, float] = {}

    BATCH = 100
    for b in range(0, len(universe), BATCH):
        chunk = universe[b : b + BATCH]
        tickers = [x["t"] for x in chunk]
        meta_by_t = {x["t"]: x for x in chunk}

        # 1) Daily bars (2y -> ~500 bars for EMA 300)
        df_1d = download_batch(tickers, period="2y", interval="1d")
        if df_1d is not None:
            multi_d = isinstance(df_1d.columns, pd.MultiIndex)
            lvl0_d = set(df_1d.columns.get_level_values(0)) if multi_d else set()
            for t in tickers:
                sub = extract_sub(df_1d, t, multi_d, lvl0_d, len(tickers))
                if sub is None or len(sub) < MIN_BARS:
                    continue
                scanned["1d"] += 1
                if len(sub) >= 2 and sub["Close"].iloc[-2] > 0:
                    day_chg[t] = round(float((sub["Close"].iloc[-1] / sub["Close"].iloc[-2] - 1) * 100), 2)
                bs, os_, fb, f65 = detect_signals(sub, "1d", latest_date, week_start)
                filtered_counts["both"]["1d"] += fb
                filtered_counts["ema65_only"]["1d"] += f65
                m = meta_by_t[t]
                if bs:
                    boxes["both"]["1d"].append({**m, **bs, "chg": day_chg.get(t)})
                if os_:
                    boxes["ema65_only"]["1d"].append({**m, **os_, "chg": day_chg.get(t)})

        # 2) Hourly bars (400d -> ~1900 1H bars & ~550 4H bars for EMA 300)
        df_1h = download_batch(tickers, period="400d", interval="1h")
        if df_1h is not None:
            multi_h = isinstance(df_1h.columns, pd.MultiIndex)
            lvl0_h = set(df_1h.columns.get_level_values(0)) if multi_h else set()
            for t in tickers:
                sub_1h = extract_sub(df_1h, t, multi_h, lvl0_h, len(tickers))
                if sub_1h is None or len(sub_1h) < MIN_BARS:
                    continue
                m = meta_by_t[t]
                # 1H
                scanned["1h"] += 1
                bs, os_, fb, f65 = detect_signals(sub_1h, "1h", latest_date, week_start)
                filtered_counts["both"]["1h"] += fb
                filtered_counts["ema65_only"]["1h"] += f65
                if bs:
                    boxes["both"]["1h"].append({**m, **bs, "chg": day_chg.get(t)})
                if os_:
                    boxes["ema65_only"]["1h"].append({**m, **os_, "chg": day_chg.get(t)})

                # 4H
                sub_4h = resample_4h_us(sub_1h)
                if len(sub_4h) >= MIN_BARS:
                    scanned["4h"] += 1
                    bs4, os4, fb4, f654 = detect_signals(sub_4h, "4h", latest_date, week_start)
                    filtered_counts["both"]["4h"] += fb4
                    filtered_counts["ema65_only"]["4h"] += f654
                    if bs4:
                        boxes["both"]["4h"].append({**m, **bs4, "chg": day_chg.get(t)})
                    if os4:
                        boxes["ema65_only"]["4h"].append({**m, **os4, "chg": day_chg.get(t)})

        elapsed = time.time() - t0
        print(
            f"{min(b + BATCH, len(universe))}/{len(universe)} ({elapsed:.0f}s) | "
            f"both[1h={len(boxes['both']['1h'])},4h={len(boxes['both']['4h'])},1d={len(boxes['both']['1d'])}] "
            f"65only[1h={len(boxes['ema65_only']['1h'])},4h={len(boxes['ema65_only']['4h'])},1d={len(boxes['ema65_only']['1d'])}]",
            flush=True,
        )

    # Sort each box: Today first, then most recent timestamp, then largest market cap
    for group in boxes.values():
        for tf in group:
            group[tf].sort(key=lambda r: (not r["today"], r["at"]), reverse=False)
            # Re-sort cleanly: today desc, at desc, mc desc
            group[tf].sort(key=lambda r: (1 if r["today"] else 0, r["at"], r["mc"]), reverse=True)

    payload = {
        "generatedAt": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "latestDate": latest_date.isoformat(),
        "weekStart": week_start.isoformat(),
        "minMarketCapM": int(MIN_MCAP // 1_000_000),
        "tmeoMax": TMEO_MAX,
        "universeCount": len(universe),
        "scanned": scanned,
        "filteredByTmeo": filtered_counts,
        "boxes": boxes,
    }
    out_path.write_text(json.dumps(payload, separators=(",", ":")), encoding="utf-8")
    print(f"Wrote {out_path} ({out_path.stat().st_size / 1024:.1f} KB) in {time.time() - t0:.1f}s")


if __name__ == "__main__":
    main()
