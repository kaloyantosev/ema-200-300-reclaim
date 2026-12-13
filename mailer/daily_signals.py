"""Action-only daily ETF signal mail.

1. Loads every tradable ETF tracked by the site:
   - One representative tradable ETF per sector from sector-terminal's universe.json
     (skips non-tradable ^ indexes, =F futures, -USD crypto, and Macro & Rates)
   - Plus every fund in EXTRA_ETFS (scripts/fetch_stocks.py), deduplicated by ticker.
2. Fetches full daily adjusted OHLC from Yahoo Finance and runs the exact EMA 200/300
   Heikin Ashi reclaim/breakdown rule (backtest/ema_200_300_test.py, same as strategy.js).
3. Keeps ONLY actionable LONG or SHORT signals on the latest completed US session
   (or last LOOKBACK_SESSIONS sessions). Rejects stale/delisted symbols and skips
   US market holidays on scheduled runs so a prior session is never emailed twice.
4. If there are NO actionable ETF signals, exits silently and sends NO email.
5. When at least one ETF gives a LONG or SHORT signal, lists entry/stop/risk plus
   the top 5 S&P 500 / 400 / 600 stocks by relative volume in each signalling sector,
   and mails it (or writes a preview with --dry-run).

Environment:
    SMTP_HOST, SMTP_PORT (465 = SSL, 587 = STARTTLS), SMTP_USER, SMTP_PASS,
    MAIL_TO (comma separated), MAIL_FROM (optional)
    MAIL_TZ (default Europe/Sofia), MAIL_HOUR (default 10), LOOKBACK_SESSIONS (default 1)
    SCHEDULE_CRON: set by GitHub Actions to the cron line that fired (DST guard).

Usage:
    python mailer/daily_signals.py --dry-run [out.html]
"""
import html
import io
import json
import os
import smtplib
import ssl
import sys
import time
from collections import Counter
from datetime import date, datetime, timezone
from email.message import EmailMessage
from pathlib import Path
from zoneinfo import ZoneInfo

import pandas as pd
import requests
import yfinance as yf

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / "backtest"), str(ROOT / "scripts")]
import ema_200_300_test as strat  # noqa: E402  same rules as strategy.js
from fetch_stocks import EXTRA_ETFS  # noqa: E402

SITE = "https://ema-200-300-reclaim.vercel.app"
UNIVERSE_URL = "https://raw.githubusercontent.com/kaloyantosev/sector-terminal/main/public/data/universe.json"
UA = {"User-Agent": "Mozilla/5.0 (compatible; ema-200-300-signal-mailer)"}
TIERS = [("Large cap (S&P 500)", "500"), ("Mid cap (S&P 400)", "400"), ("Small cap (S&P 600)", "600")]
MIN_DOLLAR_VOL = 2e6  # skip stocks trading under $2M/day: relative volume on thin stocks is noise

# sector / category -> (GICS sector or None for whole market, GICS sub-industry keywords or None)
ALL = (None, None)
SECTOR_MAP = {
    "Broad Market": ALL, "Blue Chip": ALL, "Small Cap": ALL, "Large-Cap Growth": ALL,
    "Rotation: Size & Factor": ALL,
    "Information Technology": ("Information Technology", None), "Technology": ("Information Technology", None),
    "Tech: Broad & Mega Cap": ("Information Technology", None),
    "Semiconductors": ("Information Technology", ["Semiconductor"]),
    "Tech: Semiconductors": ("Information Technology", ["Semiconductor"]),
    "Software": ("Information Technology", ["Software"]), "Cloud Computing": ("Information Technology", ["Software"]),
    "Tech: Software & Cloud": ("Information Technology", ["Software", "IT Consulting", "Internet Services"]),
    "Cybersecurity": ("Information Technology", ["Software", "Systems Software"]),
    "Tech: Cybersecurity": ("Information Technology", ["Software", "Systems Software"]),
    "Tech: AI & Robotics": ("Information Technology", ["Semiconductor", "Software", "Electronic"]),
    "Networking": ("Information Technology", ["Communications Equipment"]),
    "Communication Services": ("Communication Services", None), "Media": ("Communication Services", None),
    "Telecom": ("Communication Services", ["Telecom"]),
    "Internet": ("Communication Services", ["Interactive Media"]), "China Internet": ("Communication Services", ["Interactive Media"]),
    "Tech: Internet & Digital": ("Communication Services", ["Interactive Media", "Entertainment"]),
    "Consumer Discretionary": ("Consumer Discretionary", None),
    "Automobiles": ("Consumer Discretionary", ["Automobile", "Automotive"]),
    "Retail": ("Consumer Discretionary", ["Retail"]),
    "Travel & Leisure": ("Consumer Discretionary", ["Hotels", "Casinos", "Leisure"]),
    "Leisure & Entertainment": ("Consumer Discretionary", ["Hotels", "Casinos", "Leisure", "Restaurants"]),
    "Homebuilders": ("Consumer Discretionary", ["Homebuilding"]), "Housing / Real Estate": ("Consumer Discretionary", ["Homebuilding"]),
    "Consumer Staples": ("Consumer Staples", None),
    "Food & Beverage": ("Consumer Staples", ["Food", "Beverage", "Brewers", "Soft Drinks", "Distillers"]),
    "Personal & Household": ("Consumer Staples", ["Personal Care", "Household"]),
    "Agribusiness": ("Consumer Staples", ["Agricultural"]), "Agriculture": ("Consumer Staples", ["Agricultural"]),
    "Energy": ("Energy", None), "Energy / Oil & Gas": ("Energy", None),
    "Oil & Gas E&P": ("Energy", ["Exploration"]), "Natural Gas": ("Energy", ["Exploration"]),
    "Oil Services": ("Energy", ["Equipment & Services", "Drilling"]),
    "Energy Pipelines / MLP": ("Energy", ["Storage & Transportation"]),
    "Financials": ("Financials", None), "Europe Financials": ("Financials", None), "Financial Services": ("Financials", None),
    "Banks": ("Financials", ["Banks"]), "Regional Banks": ("Financials", ["Regional Banks"]),
    "Capital Markets": ("Financials", ["Investment Banking", "Asset Management", "Exchanges"]),
    "Broker/Dealers": ("Financials", ["Investment Banking"]),
    "Insurance": ("Financials", ["Insurance"]), "Mortgage REITs": ("Financials", ["Mortgage REIT"]),
    "Health Care": ("Health Care", None), "Pharmaceuticals": ("Health Care", ["Pharmaceuticals"]),
    "Biotechnology": ("Health Care", ["Biotechnology"]),
    "Medical Devices": ("Health Care", ["Health Care Equipment", "Health Care Supplies"]),
    "Healthcare Providers": ("Health Care", ["Health Care Facilities", "Health Care Services", "Managed Health Care"]),
    "Industrials": ("Industrials", None), "Aerospace & Defense": ("Industrials", ["Aerospace"]),
    "Defense Tech": ("Industrials", ["Aerospace"]),
    "Airlines": ("Industrials", ["Airlines"]),
    "Transportation": ("Industrials", ["Trucking", "Rail Transportation", "Air Freight", "Cargo", "Ground Transportation", "Marine"]),
    "Shipping / Maritime": ("Industrials", ["Marine"]),
    "Infrastructure": ("Industrials", ["Construction & Engineering", "Building Products"]),
    "US Infrastructure": ("Industrials", ["Construction & Engineering", "Building Products"]),
    "Construction & Materials": ("Industrials", ["Construction & Engineering", "Building Products", "Construction Materials"]),
    "Materials": ("Materials", None), "Basic Resources": ("Materials", None), "Metals & Mining": ("Materials", None),
    "Chemicals": ("Materials", ["Chemicals"]), "Steel": ("Materials", ["Steel"]),
    "Copper Miners": ("Materials", ["Copper", "Diversified Metals"]), "Industrial Metals": ("Materials", ["Copper", "Diversified Metals", "Aluminum"]),
    "Gold Miners": ("Materials", ["Gold", "Precious Metals"]), "Junior Gold Miners": ("Materials", ["Gold", "Precious Metals"]),
    "Silver Miners": ("Materials", ["Silver", "Precious Metals", "Gold"]), "Precious Metals": ("Materials", ["Gold", "Precious Metals", "Silver"]),
    "Timber & Forestry": ("Materials", ["Forest Products", "Paper"]),
    "Real Estate": ("Real Estate", None), "Real Estate ex-US": ("Real Estate", None), "REITs": ("Real Estate", None),
    "Data Center REITs": ("Real Estate", ["Data Center"]),
    "Utilities": ("Utilities", None),
}


def should_send_now():
    """In Actions, two cron lines fire (summer and winter UTC offsets); only the one that is MAIL_HOUR local sends."""
    cron = os.environ.get("SCHEDULE_CRON", "").strip()
    if not cron:
        return True  # manual or local run
    utc_hour = int(cron.split()[1])
    tz = ZoneInfo(os.environ.get("MAIL_TZ", "Europe/Sofia"))
    now = datetime.now(timezone.utc)
    local = now.replace(hour=utc_hour, minute=0, second=0, microsecond=0).astimezone(tz)
    return local.hour == int(os.environ.get("MAIL_HOUR", "10"))


def is_tradable_etf(s):
    sym = str(s.get("yf_symbol", ""))
    if not sym or sym.startswith("^") or sym.endswith("=F") or sym.endswith("-USD"):
        return False
    if s.get("file") in strat.SKIP or s.get("category") in strat.SKIP_CAT:
        return False
    return True


def load_etf_universe():
    """Return deduplicated list of actionable ETFs (universe.json one-per-sector ETFs + EXTRA_ETFS)."""
    uni = None
    for attempt in range(3):
        try:
            r = requests.get(UNIVERSE_URL, headers=UA, timeout=30)
            r.raise_for_status()
            uni = r.json()
            break
        except Exception as e:
            if attempt == 2:
                raise
            print(f"universe fetch retry {attempt + 1}: {e}")
            time.sleep(3)

    best = {}
    for s in uni["sectors"]:
        if not is_tradable_etf(s):
            continue
        key = strat.ALIASES.get(s["sector"], s["sector"])
        if key not in best or s["start_date"] < best[key]["start_date"]:
            best[key] = s

    by_yf = {}
    for s in best.values():
        yf_sym = s["yf_symbol"]
        by_yf[yf_sym] = {
            "yf_symbol": yf_sym,
            "symbol": s.get("tv_symbol") or yf_sym,
            "name": s["name"],
            "category": s["category"],
            "sector": s["sector"],
        }
    for cat, funds in EXTRA_ETFS.items():
        for t, name in funds.items():
            by_yf.setdefault(t, {
                "yf_symbol": t,
                "symbol": t,
                "name": name,
                "category": cat,
                "sector": cat,
            })
    return list(by_yf.values())


def download_etf_history(items):
    """Batch-download full daily OHLC for all ETFs from Yahoo Finance."""
    frames = {}
    tickers = [s["yf_symbol"] for s in items]
    for b in range(0, len(tickers), 75):
        batch = tickers[b:b + 75]
        df = None
        for attempt in range(3):
            try:
                df = yf.download(batch, period="max", interval="1d", auto_adjust=True,
                                 group_by="ticker", progress=False, threads=True)
                break
            except Exception as e:
                print(f"Yahoo batch {b} retry {attempt + 1}: {e}")
                time.sleep(5)
        if df is None or df.empty:
            continue
        multi = isinstance(df.columns, pd.MultiIndex)
        lvl0 = set(df.columns.get_level_values(0)) if multi else set()
        for t in batch:
            if multi:
                if t not in lvl0:
                    continue
                sub = df[t]
            else:
                if len(batch) != 1:
                    continue
                sub = df
            x = sub.dropna(subset=["Open", "High", "Low", "Close"])
            x = x[(x[["Open", "High", "Low", "Close"]] > 0).all(axis=1)]
            if len(x) >= strat.WARMUP + 2:
                frames[t] = x
    return frames


def etf_signals(lookback):
    items = load_etf_universe()
    frames = download_etf_history(items)

    last_dates = [df.index[-1].strftime("%Y-%m-%d") for df in frames.values()]
    newest = Counter(last_dates).most_common(1)[0][0] if last_dates else None
    if newest is None:
        return [], None, [s["yf_symbol"] for s in items]

    # Collect the last `lookback` completed trading sessions up to `newest` from fresh symbols.
    # Rejects stale/delisted ETFs whose last bar was weeks/months ago.
    fresh_dates = sorted({d.strftime("%Y-%m-%d") for df in frames.values()
                          if df.index[-1].strftime("%Y-%m-%d") == newest
                          for d in df.index[-max(lookback, 5):]})
    target_dates = set(fresh_dates[-lookback:])

    sigs, failed = [], []
    for s in items:
        df = frames.get(s["yf_symbol"])
        if df is None:
            failed.append(s["yf_symbol"])
            continue
        d = {
            "dates": [t.strftime("%Y-%m-%d") for t in df.index],
            "open": df["Open"].tolist(),
            "high": df["High"].tolist(),
            "low": df["Low"].tolist(),
            "close": df["Close"].tolist(),
        }
        for e in strat.events(d):
            if e["date"] in target_dates and e["dir"] in ("long", "short"):
                sigs.append({**e, "symbol": s["symbol"], "yf": s["yf_symbol"],
                             "name": s["name"], "category": s["category"],
                             "sector": s["sector"], "last": d["dates"][-1]})
    return sigs, newest, failed


def is_stale_holiday_session(newest):
    """Avoid re-sending Friday's signals on Tuesday morning if Monday was a US market holiday."""
    if not os.environ.get("SCHEDULE_CRON", "").strip():
        return False  # manual or local run
    today_ny = datetime.now(ZoneInfo("America/New_York")).date()
    session_dt = date.fromisoformat(newest)
    age_days = (today_ny - session_dt).days
    # Monday morning expects Friday's close (<= 3 days old); Tue-Fri expects yesterday's close (<= 1 day old)
    max_age = 3 if today_ny.weekday() == 0 else 1
    return age_days > max_age


def constituents():
    rows = []
    for _, idx in TIERS:
        r = requests.get(f"https://en.wikipedia.org/wiki/List_of_S%26P_{idx}_companies", headers=UA, timeout=30)
        r.raise_for_status()
        t = pd.read_html(io.StringIO(r.text))[0][["Symbol", "Security", "GICS Sector", "GICS Sub-Industry"]]
        t["tier"] = idx
        rows.append(t)
    df = pd.concat(rows, ignore_index=True)
    df["yf"] = df["Symbol"].astype(str).str.replace(".", "-", regex=False)  # BRK.B -> BRK-B on Yahoo
    return df


def pool_for(cons, key):
    gics, subs = SECTOR_MAP[key]
    base = cons if gics is None else cons[cons["GICS Sector"] == gics]
    if subs:
        m = cons["GICS Sub-Industry"].str.contains("|".join(subs), case=False, regex=True)
        return cons[m], base  # sub-industry match first, sector as fallback
    return base, base


def volume_metrics(tickers):
    sorted_t = sorted(tickers)
    if not sorted_t:
        return {}
    data = yf.download(sorted_t, period="6mo", auto_adjust=True, progress=False, threads=True)
    if data is None or data.empty:
        return {}
    multi = isinstance(data.columns, pd.MultiIndex)
    out = {}
    for t in sorted_t:
        try:
            if multi:
                v, c = data["Volume"][t].dropna(), data["Close"][t].dropna()
            elif len(sorted_t) == 1:
                v, c = data["Volume"].dropna(), data["Close"].dropna()
            else:
                continue
        except KeyError:
            continue
        if len(v) < 60 or len(c) < 11:
            continue
        v10, v50 = v.iloc[-10:].mean(), v.iloc[-60:-10].mean()
        dollar10 = float((c.iloc[-10:] * v.iloc[-10:]).mean())
        if v50 <= 0 or dollar10 < MIN_DOLLAR_VOL:
            continue
        out[t] = {"relvol": float(v10 / v50), "dollar10": dollar10, "ret10": float(c.iloc[-1] / c.iloc[-11] - 1)}
    return out


def pick(pool, fallback, metrics, tier, n=5):
    def top(df):
        df = df[(df["tier"] == tier) & df["yf"].isin(metrics.keys())].copy()
        df["relvol"] = df["yf"].map(lambda t: metrics[t]["relvol"])
        return df.sort_values("relvol", ascending=False).head(n)
    best = top(pool).assign(fill=False)
    if len(best) < n:
        extra = top(fallback[~fallback["yf"].isin(best["yf"])]).head(n - len(best)).assign(fill=True)
        best = extra if best.empty else pd.concat([best, extra])
    return best


def build_mail(sigs, newest, failed, groups, metrics, stock_err=None):
    e = html.escape
    ordered = sorted(sigs, key=lambda s: (s["dir"] != "long", s["yf"]))
    longs = [s for s in ordered if s["dir"] == "long"]
    shorts = [s for s in ordered if s["dir"] == "short"]
    tag_parts = []
    if longs:
        tag_parts.append(f"{len(longs)} LONG ({', '.join(s['yf'] for s in longs[:4])}{'…' if len(longs) > 4 else ''})")
    if shorts:
        tag_parts.append(f"{len(shorts)} SHORT ({', '.join(s['yf'] for s in shorts[:4])}{'…' if len(shorts) > 4 else ''})")
    subject = f"EMA 200/300 ETF action {newest}: {' · '.join(tag_parts)}"

    plain_lines = [f"EMA 200/300 actionable ETF signals for {newest}: {len(longs)} LONG, {len(shorts)} SHORT", ""]
    for s in ordered:
        plain_lines.append(
            f"- {s['dir'].upper()} {s['yf']} ({s['name']}): entry {s['entry']:.2f}, stop {s['stop']:.2f} "
            f"({s['risk'] * 100:.1f}% risk) on {s['date']}"
        )
    plain_lines += ["", f"Site: {SITE}"]

    th = 'style="text-align:left;padding:4px 10px;border-bottom:1px solid #ccc;font-size:12px;color:#555"'
    td = 'style="padding:3px 10px;border-bottom:1px solid #eee;font-size:13px;vertical-align:top"'
    parts = [
        '<div style="font-family:Segoe UI,Arial,sans-serif;color:#16181d;max-width:900px">',
        f"<p style='margin:0 0 14px;color:#555'>Session of <b>{e(str(newest))}</b>: "
        f"<b style='color:#0a7f4f'>{len(longs)} LONG</b>, <b style='color:#c0352b'>{len(shorts)} SHORT</b> ETF signals. "
        f"<a href='{SITE}'>Open the site</a></p>",
    ]
    for s in ordered:
        col = "#0a7f4f" if s["dir"] == "long" else "#c0352b"
        parts.append(
            f"<h3 style='margin:20px 0 4px;font-size:16px'>"
            f"<span style='color:{col}'>{s['dir'].upper()}</span> "
            f"&nbsp;{e(s['yf'])} <span style='font-weight:400;color:#555'>{e(s['name'])}</span></h3>"
            f"<p style='margin:0 0 8px;color:#555;font-size:13px'>"
            f"Entry <b>{s['entry']:.2f}</b> &middot; Stop <b>{s['stop']:.2f}</b> "
            f"({s['risk'] * 100:.1f}% risk) &middot; {e(s['date'])}</p>"
        )
        g = groups.get(s["sector"])
        if not g:
            note = stock_err or "No US sector stock list mapped for this ETF (international / thematic)."
            parts.append(f"<p style='margin:0;color:#777;font-size:13px'>{e(note)}</p>")
            continue
        picks = [g["picks"][tier] for _, tier in TIERS]
        parts.append(f"<table style='border-collapse:collapse'><tr>{''.join(f'<th {th}>{lbl}</th>' for lbl, _ in TIERS)}</tr>")
        for k in range(5):
            cells = []
            for best in picks:
                if k < len(best):
                    r = best.iloc[k]
                    tag = " &middot; same sector" if r["fill"] else ""
                    cells.append(
                        f"<td {td}><b>{e(str(r['Symbol']))}</b> {e(str(r['Security']))} "
                        f"<span style='color:#888;font-size:11px'>{metrics[r['yf']]['relvol']:.1f}x vol{tag}</span></td>"
                    )
                else:
                    cells.append(f"<td {td}></td>")
            parts.append(f"<tr>{''.join(cells)}</tr>")
        parts.append("</table>")
    if failed:
        parts.append(f"<p style='color:#777;font-size:12px'>Could not load prices for: {e(', '.join(failed[:15]))}{'…' if len(failed) > 15 else ''}.</p>")
    parts.append(
        "<p style='color:#777;font-size:12px;margin-top:18px'>Rules: daily Heikin Ashi, EMA 200/300 on the HA close; "
        "long after a break below both lines once the whole HA body is above both (shorts mirrored); "
        "flat filter blocks signals when EMAs stay within 0.2% for 40 days with &lt;2% 20d slope. "
        "Mail sends only when at least one ETF fires a LONG or SHORT signal. Not investment advice.</p></div>"
    )
    return subject, "\n".join(plain_lines), "".join(parts)


def send(subject, body_text, body_html):
    host, user, pw, to = (os.environ.get(k, "") for k in ("SMTP_HOST", "SMTP_USER", "SMTP_PASS", "MAIL_TO"))
    if not (host and user and pw and to):
        sys.exit("SMTP_HOST, SMTP_USER, SMTP_PASS and MAIL_TO must be set (GitHub repository secrets).")
    port = int(os.environ.get("SMTP_PORT") or 465)
    msg = EmailMessage()
    msg["Subject"], msg["From"], msg["To"] = subject, os.environ.get("MAIL_FROM") or user, to
    msg.set_content(body_text)
    msg.add_alternative(body_html, subtype="html")
    ctx = ssl.create_default_context()
    if port == 465:
        with smtplib.SMTP_SSL(host, port, context=ctx, timeout=60) as s:
            s.login(user, pw)
            s.send_message(msg)
    else:
        with smtplib.SMTP(host, port, timeout=60) as s:
            s.starttls(context=ctx)
            s.login(user, pw)
            s.send_message(msg)


def main():
    dry = "--dry-run" in sys.argv
    if not dry and not should_send_now():
        print("Not the mail hour in", os.environ.get("MAIL_TZ", "Europe/Sofia"), "for this cron line; exiting.")
        return
    lookback = max(1, int(os.environ.get("LOOKBACK_SESSIONS", "1")))
    sigs, newest, failed = etf_signals(lookback)
    if newest is None:
        sys.exit("No ETF price data could be loaded.")
    if lookback == 1 and is_stale_holiday_session(newest):
        print(f"Latest US session {newest} is from a prior holiday-adjacent day; skipping duplicate check.")
        return
    print(f"{len(sigs)} actionable ETF signals on {newest} (lookback={lookback}); {len(failed)} symbols failed to load.")

    # Action-only gate: never send an email when there is no LONG or SHORT ETF signal.
    if not sigs:
        print("No actionable LONG/SHORT ETF signals; skipping email.")
        return

    groups, metrics, stock_err = {}, {}, None
    mapped = [s for s in sigs if s["sector"] in SECTOR_MAP]
    if mapped:
        try:
            cons = constituents()
            for s in mapped:
                groups.setdefault(s["sector"], {"sigs": []})["sigs"].append(s)
            pools = {k: pool_for(cons, k) for k in groups}
            tickers = set()
            for pool, fallback in pools.values():
                tickers |= set(pool["yf"]) | set(fallback["yf"])
            metrics = volume_metrics(tickers)
            for k, g in groups.items():
                g["picks"] = {tier: pick(*pools[k], metrics, tier) for _, tier in TIERS}
        except Exception as e:
            stock_err = f"Sector stock list temporarily unavailable ({e})."
            print("Warning:", stock_err)
            groups = {}

    subject, body_text, body_html = build_mail(sigs, newest, failed, groups, metrics, stock_err)
    if dry:
        out = Path(next((a for a in sys.argv[1:] if a.endswith(".html")), "signal_mail_preview.html"))
        out.write_text(body_html, encoding="utf8")
        print("Subject:", subject, "\nWrote", out.resolve())
    else:
        send(subject, body_text, body_html)
        print("Sent:", subject)


if __name__ == "__main__":
    main()
