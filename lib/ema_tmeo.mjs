// Shared pure-JS engine: Heikin Ashi + Pine-exact EMA 65/300 + Pine-exact TMEO (20, 5) + ATR buffer
// Timeframes: 4H (ETH 04:00, 08:00, 12:00, 16:00 ET built from 700d 1H) and Daily (1D).
// Used identically by Vercel serverless functions (api/scan-batch.mjs), CLI scanner, and 500-stock backtester.

export const MIN_BARS = 305;
export const TMEO_LOOKBACK = 20;
export const TMEO_SMOOTH = 5;
export const TMEO_LIMIT = 36;
export const ATR_PERIOD = 14;
export const BUFFER_ATR_MULT = 0.75;
export const BUFFER_MIN_PCT = { "4h": 0.0075, "1d": 0.01 };
// ATR-Guarded Equilibrium Retest entry rule (shared by screener & 500-stock backtester)
export const RETEST_PULLBACK_FRAC = 0.45;
export const RETEST_MIN_SL_ATR = 1.5;
export const RETEST_MAX_BARS = 20;
export const RETEST_CANCEL_R = 1.5;

// Minimum Daily RVOL (20D): 4H >= 1.70x across all caps; Daily (backtest) Small >= 0.75x, Mid & Large >= 1.00x
export const MIN_RVOL_4H = 1.7;
export const MIN_RVOL_BY_TIER = { small: 0.75, mid: 1.0, large: 1.0 };

/**
 * Keep only common stocks & foreign equity ADRs ("American Depositary Shares").
 * Excludes corporate notes/baby bonds, debentures, preferred/convertible shares,
 * non-ADR preferred depositary shares, closed-end funds, ETFs/ETNs, warrants, rights, and debt trusts.
 */
export function isCommonStock(symbol, name) {
  const s = String(name || "").trim();
  if (!s) return true;
  if (/\d+(?:\.\d+)?%/.test(s)) return false;
  if (/\b(Notes?|Due\s+\d{4}|Debentures?|Bonds?|Subordinated|Fixed[\s-]Rate|Fixed-to-Floating|Floating[\s-]Rate|Variable[\s-]Rate|Reset[\s-]Rate)\b/i.test(s)) return false;
  if (/\b(Senior|Junior|Global|Medium-Term)\s+Not/i.test(s)) return false;
  if (/\b(Preferr\w*|Convertibl\w*|Cumulativ\w*|Non-Cumulativ\w*|Perpetual|Series\s+[A-Z0-9]\b|Corporate\s+Units?|Tangible\s+Equity\s+Unit\w*|Mandatory\s+Convert\w*)\b/i.test(s)) return false;
  if (/\bDepositar\w*\s+Sha/i.test(s) && !/\bAmerican\s+Depositar/i.test(s)) return false;
  if (/\bDepositor\w*\s+Sha/i.test(s) && !/\bAmerican\s+Depositor/i.test(s)) return false;
  if (/\b(ETF|ETN|Warrants?|Rights?|Closed-End|Fund|STRATS)\b/i.test(s)) return false;
  if (/\b(Term|Income|Dividend|Equity|Small-Cap|Micro-Cap|Resources|Technology|Allocation|Royalty|Opportunit(?:y|ies)|Sciences)\s+Trust\b/i.test(s)) return false;
  return true;
}

export function getCapTier(mcapM) {
  const m = Number(mcapM) || 0;
  if (m >= 10000) return "large";
  if (m >= 2000) return "mid";
  return "small";
}

export function getMinRvolForCap(mcapM, tf = "4h") {
  return tf === "4h" ? MIN_RVOL_4H : MIN_RVOL_BY_TIER[getCapTier(mcapM)];
}

/** Map each daily bar date -> its 20-day prior-average relative volume (RVOL). */
export function computeDailyRvolMap(bars1d, lookback = 20) {
  const map = new Map();
  if (!bars1d?.length) return map;
  for (let i = 0; i < bars1d.length; i++) {
    const start = Math.max(0, i - lookback);
    let sum = 0, cnt = 0;
    for (let k = start; k < i; k++) {
      const v = bars1d[k].v || 0;
      if (v > 0) { sum += v; cnt++; }
    }
    const rvol = cnt >= 5 && sum > 0 ? Math.round((bars1d[i].v / (sum / cnt)) * 100) / 100 : null;
    map.set(bars1d[i].date, rvol);
  }
  return map;
}

/**
 * Compute ATR-Guarded Equilibrium Retest limit price after signal close.
 * Pulls back up to 45% of initial risk toward the HA-body SL while preserving >= 1.5*ATR14 cushion above SL.
 * Returns null if initial stop distance is tighter than 1.5*ATR14 (noise trap).
 */
export function computeRetestEntry(entry, sl, atr, dir) {
  const origRisk = dir === "U" ? entry - sl : sl - entry;
  if (!Number.isFinite(origRisk) || origRisk <= 0) return null;
  const floor = Number.isFinite(atr) && atr > 0 ? RETEST_MIN_SL_ATR * atr : 0;
  const maxDepth = origRisk - floor;
  if (maxDepth <= 0) return null;
  const depth = Math.min(RETEST_PULLBACK_FRAC * origRisk, maxDepth);
  return dir === "U" ? entry - depth : entry + depth;
}

const HOSTS = ["query1.finance.yahoo.com", "query2.finance.yahoo.com"];
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const fmtETFull = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

const fmtETDate = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

export function getETParts(epochSec) {
  const parts = fmtETFull.formatToParts(new Date(epochSec * 1000));
  let y = "", m = "", d = "", h = 0, min = 0;
  for (const p of parts) {
    if (p.type === "year") y = p.value;
    else if (p.type === "month") m = p.value;
    else if (p.type === "day") d = p.value;
    else if (p.type === "hour") h = Number(p.value) === 24 ? 0 : Number(p.value);
    else if (p.type === "minute") min = Number(p.value);
  }
  const date = `${y}-${m}-${d}`;
  return {
    date,
    hour: h,
    min,
    str: `${date} ${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`,
  };
}

export function getNowET() {
  return getETParts(Math.floor(Date.now() / 1000));
}

export function mondayOf(dateStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const dow = dt.getUTCDay();
  const offset = dow === 0 ? 6 : dow - 1;
  dt.setUTCDate(dt.getUTCDate() - offset);
  return dt.toISOString().slice(0, 10);
}

/**
 * Determine the latest fully closed US trading session date from SPY daily bars.
 * Today's date is excluded until US regular close + 5m settle (16:05 ET).
 */
export async function resolveClosedSession() {
  const nowET = getNowET();
  const marketClosedToday = nowET.hour > 16 || (nowET.hour === 16 && nowET.min >= 5);
  const res = await fetchYahooChart("SPY", "1mo", "1d", false, 0);
  if (!res?.timestamp?.length) {
    throw new Error("Failed to fetch SPY daily bars to determine closed US session");
  }
  const dates = [];
  for (let i = 0; i < res.timestamp.length; i++) {
    const c = res.indicators?.quote?.[0]?.close?.[i];
    if (c == null || c <= 0) continue;
    const dStr = fmtETDate.format(new Date(res.timestamp[i] * 1000));
    if (dStr > nowET.date) continue;
    if (dStr === nowET.date && !marketClosedToday) continue;
    if (dates[dates.length - 1] !== dStr) dates.push(dStr);
  }
  const latestClosedDate = dates[dates.length - 1];
  if (!latestClosedDate) throw new Error("No closed US session found in SPY data");
  return {
    latestClosedDate,
    weekStart: mondayOf(latestClosedDate),
    todayET: nowET.date,
    nowETStr: nowET.str,
    marketClosedToday: latestClosedDate === nowET.date,
  };
}

export async function fetchYahooChart(symbol, range, interval, includePrePost, hostIdx = 0) {
  const host = HOSTS[hostIdx % HOSTS.length];
  const url =
    `https://${host}/v8/finance/chart/${encodeURIComponent(symbol)}` +
    `?range=${range}&interval=${interval}` +
    (includePrePost ? "&includePrePost=true" : "");
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 14000);
  try {
    const r = await fetch(url, {
      headers: { "User-Agent": UA, Accept: "application/json" },
      signal: ac.signal,
    });
    if (!r.ok) return null;
    const j = await r.json();
    return j?.chart?.result?.[0] ?? null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Pine Script ta.ema: SMA seed on first `length` bars, then alpha = 2/(length+1). */
export function pineEma(vals, length) {
  const n = vals.length;
  const out = new Float64Array(n);
  out.fill(NaN);
  if (n < length) return out;
  let sum = 0;
  for (let i = 0; i < length; i++) sum += vals[i];
  out[length - 1] = sum / length;
  const a = 2 / (length + 1);
  const b = 1 - a;
  for (let i = length; i < n; i++) {
    out[i] = a * vals[i] + b * out[i - 1];
  }
  return out;
}

/** Heikin Ashi OHLC arrays from bar objects. */
export function computeHeikinAshi(bars) {
  const n = bars.length;
  const hc = new Float64Array(n);
  const ho = new Float64Array(n);
  const hh = new Float64Array(n);
  const hl = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const b = bars[i];
    hc[i] = (b.o + b.h + b.l + b.c) * 0.25;
    ho[i] = i === 0 ? (b.o + b.c) * 0.5 : (ho[i - 1] + hc[i - 1]) * 0.5;
    hh[i] = Math.max(b.h, ho[i], hc[i]);
    hl[i] = Math.min(b.l, ho[i], hc[i]);
  }
  return { ho, hh, hl, hc };
}

/** Exact Pine Script TMEO (Trend Maturity Line) on close series (Heikin Ashi close). */
export function computeTmeo(close, lookback = TMEO_LOOKBACK, smooth = TMEO_SMOOTH) {
  const n = close.length;
  const out = new Float64Array(n);
  out.fill(NaN);
  if (n <= lookback + smooth) return out;

  const csum = new Float64Array(n);
  csum[0] = 0;
  for (let i = 1; i < n; i++) {
    csum[i] = csum[i - 1] + Math.abs(close[i] - close[i - 1]);
  }

  const eff = new Float64Array(n);
  eff.fill(NaN);
  for (let i = lookback; i < n; i++) {
    const path = csum[i] - csum[i - lookback];
    eff[i] = path > 0 ? ((close[i] - close[i - lookback]) / path) * 100 : 0;
  }

  const wSum = (smooth * (smooth + 1)) / 2;
  for (let i = lookback + smooth - 1; i < n; i++) {
    let acc = 0;
    for (let k = 0; k < smooth; k++) {
      acc += eff[i - smooth + 1 + k] * (k + 1);
    }
    out[i] = acc / wSum;
  }
  return out;
}

/** Wilder's ATR(14) matching Pine Script ta.atr(14). */
export function computeATR(bars, len = ATR_PERIOD) {
  const n = bars.length;
  const tr = new Float64Array(n);
  const atr = new Float64Array(n);
  atr.fill(NaN);
  for (let i = 0; i < n; i++) {
    const b = bars[i];
    if (i === 0) {
      tr[i] = b.h - b.l;
    } else {
      const pc = bars[i - 1].c;
      tr[i] = Math.max(b.h - b.l, Math.abs(b.h - pc), Math.abs(b.l - pc));
    }
  }
  if (n < len) return atr;
  let sum = 0;
  for (let i = 0; i < len; i++) sum += tr[i];
  atr[len - 1] = sum / len;
  for (let i = len; i < n; i++) {
    atr[i] = (atr[i - 1] * (len - 1) + tr[i]) / len;
  }
  return atr;
}

/** Parse Yahoo 1D chart result into closed daily bars (<= latestClosedDate). */
export function parseDailyBars(res, latestClosedDate) {
  if (!res?.timestamp?.length) return [];
  const ts = res.timestamp;
  const q = res.indicators?.quote?.[0];
  if (!q) return [];
  const bars = [];
  for (let i = 0; i < ts.length; i++) {
    const o = q.open?.[i], h = q.high?.[i], l = q.low?.[i], c = q.close?.[i];
    if (o == null || h == null || l == null || c == null || o <= 0 || c <= 0) continue;
    const v = Number(q.volume?.[i]) || 0;
    const date = fmtETDate.format(new Date(ts[i] * 1000));
    if (latestClosedDate && date > latestClosedDate) continue;
    const bar = { ts: ts[i], date, label: date, o, h, l, c, v };
    if (bars.length && bars[bars.length - 1].date === date) {
      bars[bars.length - 1] = bar;
    } else {
      bars.push(bar);
    }
  }
  return bars;
}

/**
 * Parse Yahoo 1H (includePrePost=true) chart result into strictly closed TradingView ETH 4H bars
 * (04:00, 08:00, 12:00, 16:00 ET). Drops today's bars until market closes and drops any still-forming 4H block.
 */
export function parse4HBars(res, latestClosedDate, nowEpoch = Math.floor(Date.now() / 1000)) {
  if (!res?.timestamp?.length) return [];
  const ts = res.timestamp;
  const q = res.indicators?.quote?.[0];
  if (!q) return [];

  const bars4h = [];
  let cur4Key = null;

  for (let i = 0; i < ts.length; i++) {
    const o = q.open?.[i], h = q.high?.[i], l = q.low?.[i], c = q.close?.[i];
    if (o == null || h == null || l == null || c == null || o <= 0 || c <= 0) continue;
    const v = Number(q.volume?.[i]) || 0;
    const tSec = ts[i];
    const et = getETParts(tSec);
    if (latestClosedDate && et.date > latestClosedDate) continue;
    if (et.min !== 0 && et.min !== 30) continue;
    const dur1h = (et.hour === 9 && et.min === 0) || (et.hour === 15 && et.min === 30) ? 1800 : 3600;
    if (tSec + dur1h > nowEpoch) continue;

    const blk = Math.floor(et.hour / 4) * 4;
    const key = `${et.date}|${blk}`;
    const blkEndOffsetSec = ((blk + 4) - et.hour) * 3600 - et.min * 60;
    const blkClosed = tSec + blkEndOffsetSec <= nowEpoch || (latestClosedDate && et.date < latestClosedDate);

    if (key !== cur4Key) {
      cur4Key = key;
      bars4h.push({
        ts: tSec,
        date: et.date,
        label: `${et.date} ${String(blk).padStart(2, "0")}:00`,
        o, h, l, c, v,
        closed: blkClosed,
      });
    } else {
      const last = bars4h[bars4h.length - 1];
      if (h > last.h) last.h = h;
      if (l < last.l) last.l = l;
      last.c = c;
      last.v += v;
      last.closed = last.closed && blkClosed;
    }
  }

  while (bars4h.length && !bars4h[bars4h.length - 1].closed) {
    bars4h.pop();
  }

  return bars4h;
}

/** Recent (latest closed daily) volume vs 20-day prior average volume. */
export function computeVolumeStats(bars1d, lookback = 20) {
  const n = bars1d?.length ?? 0;
  if (n === 0) return { vol: null, avgVol: null, rvol: null };
  const vol = Math.round(bars1d[n - 1].v || 0);
  const start = Math.max(0, n - 1 - lookback);
  let sum = 0, cnt = 0;
  for (let i = start; i < n - 1; i++) {
    const v = bars1d[i].v || 0;
    if (v > 0) { sum += v; cnt++; }
  }
  if (cnt === 0) return { vol, avgVol: null, rvol: null };
  const avgVol = Math.round(sum / cnt);
  const rvol = avgVol > 0 ? Math.round((vol / avgVol) * 100) / 100 : null;
  return { vol, avgVol, rvol };
}

const r2 = (x) => Math.round(x * 100) / 100;

/**
 * Run the exact Heikin Ashi + EMA 65/300 + ATR buffer + TMEO ±36 rule across all historical bars.
 * Returns every valid historical signal (both & ema65) with its local HA body stop loss (without wicks).
 * Used by both the live screener (filtering to [weekStart, latestClosedDate]) and the 500-stock backtester.
 */
export function evaluateBars(bars, tf = "1d") {
  const n = bars.length;
  if (n < MIN_BARS) {
    return { signals: [], filtBoth: [], filt65: [], hc: null, ho: null, e65: null, e300: null, tmeo: null };
  }

  const { ho, hh, hl, hc } = computeHeikinAshi(bars);
  const e65 = pineEma(hc, 65);
  const e300 = pineEma(hc, 300);
  const tmeo = computeTmeo(hc, TMEO_LOOKBACK, TMEO_SMOOTH);
  const atr = computeATR(bars, ATR_PERIOD);
  const minPct = BUFFER_MIN_PCT[tf] ?? 0.0075;
  const bufAt = (i, ref) => Math.max(ref * minPct, (Number.isNaN(atr[i]) ? 0 : atr[i]) * BUFFER_ATR_MULT);

  const hi299 = Math.max(e65[299], e300[299]);
  const lo299 = Math.min(e65[299], e300[299]);
  let armUp = hc[299] < lo299 - bufAt(299, lo299);
  let armDn = hc[299] > hi299 + bufAt(299, hi299);
  let arm65Up = hc[299] < e65[299] - bufAt(299, e65[299]);
  let arm65Dn = hc[299] > e65[299] + bufAt(299, e65[299]);

  // Track last time price was on the opposite side of the EMA(s) to bound the local swing lookback for SL
  let lastAboveBoth = 299;
  let lastBelowBoth = 299;
  let lastAbove65 = 299;
  let lastBelow65 = 299;

  const signals = [];
  const filtBoth = [];
  const filt65 = [];

  const localBodySL = (i, dir, refStart) => {
    // Walk back over the recent dip/rally (at least 10 bars, capped at 60 bars) to find local HA body extreme (no wicks)
    const start = Math.max(299, Math.min(refStart, i - 10), i - 60);
    if (dir === "U") {
      let sl = Infinity;
      for (let k = start; k <= i; k++) {
        const bodyLow = ho[k] < hc[k] ? ho[k] : hc[k];
        if (bodyLow < sl) sl = bodyLow;
      }
      return sl;
    } else {
      let sl = -Infinity;
      for (let k = start; k <= i; k++) {
        const bodyHigh = ho[k] > hc[k] ? ho[k] : hc[k];
        if (bodyHigh > sl) sl = bodyHigh;
      }
      return sl;
    }
  };

  for (let i = 300; i < n; i++) {
    const cNow = hc[i];
    const oNow = ho[i];
    const aNow = e65[i];
    const bNow = e300[i];
    const hiE = Math.max(aNow, bNow);
    const loE = Math.min(aNow, bNow);

    const aboveBoth = cNow > hiE + bufAt(i, hiE);
    const belowBoth = cNow < loE - bufAt(i, loE);
    const above65 = cNow > aNow + bufAt(i, aNow);
    const below65 = cNow < aNow - bufAt(i, aNow);

    const rawUpBoth = aboveBoth && armUp;
    const rawDnBoth = belowBoth && armDn;
    const rawUp65 = above65 && arm65Up;
    const rawDn65 = below65 && arm65Dn;

    // Capture prior opposite-side index before updating for this bar
    const prevAboveBoth = lastAboveBoth;
    const prevBelowBoth = lastBelowBoth;
    const prevAbove65 = lastAbove65;
    const prevBelow65 = lastBelow65;

    if (rawUpBoth) armUp = false;
    if (rawDnBoth) armDn = false;
    if (belowBoth) armUp = true;
    if (aboveBoth) armDn = true;

    if (rawUp65) arm65Up = false;
    if (rawDn65) arm65Dn = false;
    if (below65) arm65Up = true;
    if (above65) arm65Dn = true;

    if (aboveBoth) lastAboveBoth = i;
    if (belowBoth) lastBelowBoth = i;
    if (above65) lastAbove65 = i;
    if (below65) lastBelow65 = i;

    if (i < MIN_BARS) continue;
    const tm = tmeo[i];
    if (Number.isNaN(tm)) continue;

    const bullishHA = cNow > oNow;
    const bearishHA = cNow < oNow;

    const upBoth = rawUpBoth && aNow < bNow && bullishHA;
    const dnBoth = rawDnBoth && aNow > bNow && bearishHA;
    const up65 = !upBoth && rawUp65 && bullishHA;
    const dn65 = !dnBoth && rawDn65 && bearishHA;

    const pushSig = (kind, dir, refStart) => {
      const sl = localBodySL(i, dir, refStart);
      const atrI = Number.isNaN(atr[i]) ? 0 : atr[i];
      const limitEntry = computeRetestEntry(bars[i].c, sl, atrI, dir);
      if (limitEntry == null) return;
      signals.push({
        kind,
        dir,
        i,
        date: bars[i].date,
        label: bars[i].label,
        tmeo: r2(tm),
        entry: bars[i].c,
        limitEntry: r2(limitEntry),
        sl: r2(sl),
        atr: r2(atrI),
      });
    };

    if (upBoth) {
      if (tm > TMEO_LIMIT) filtBoth.push(bars[i].date);
      else pushSig("both", "U", prevAboveBoth);
    } else if (dnBoth) {
      if (tm < -TMEO_LIMIT) filtBoth.push(bars[i].date);
      else pushSig("both", "D", prevBelowBoth);
    } else if (up65) {
      if (tm > TMEO_LIMIT) filt65.push(bars[i].date);
      else pushSig("ema65", "U", prevAbove65);
    } else if (dn65) {
      if (tm < -TMEO_LIMIT) filt65.push(bars[i].date);
      else pushSig("ema65", "D", prevBelow65);
    }
  }

  return { signals, filtBoth, filt65, hc, ho, hh, hl, e65, e300, tmeo };
}

/**
 * Screener wrapper: returns the latest valid Both and 65-Only signal within [weekStart, latestClosedDate].
 */
export function detectHASignals(bars, latestClosedDate, weekStart, tf = "1d") {
  const n = bars.length;
  if (n < MIN_BARS) {
    return { both: null, ema65: null, filtBoth: 0, filt65: 0 };
  }
  const ev = evaluateBars(bars, tf);
  const lastClose = bars[n - 1].c;
  const lastHC = ev.hc[n - 1];
  const lastE65 = ev.e65[n - 1];
  const lastE300 = ev.e300[n - 1];
  const lastTmeo = Number.isNaN(ev.tmeo[n - 1]) ? null : r2(ev.tmeo[n - 1]);

  let both = null;
  let ema65 = null;
  for (const s of ev.signals) {
    if (s.date < weekStart || s.date > latestClosedDate) continue;
    const obj = {
      dir: s.dir,
      at: s.label,
      lastClose: s.date === latestClosedDate ? 1 : 0,
      tmeo: s.tmeo,
      tmeoNow: lastTmeo,
      p: r2(lastClose),
      e65: r2(lastE65),
      e300: r2(lastE300),
      limitEntry: s.limitEntry ?? null,
      sl: s.sl ?? null,
      stillValid:
        s.kind === "both"
          ? s.dir === "U"
            ? lastHC > lastE65 && lastHC > lastE300 ? 1 : 0
            : lastHC < lastE65 && lastHC < lastE300 ? 1 : 0
          : s.dir === "U"
            ? lastHC > lastE65 ? 1 : 0
            : lastHC < lastE65 ? 1 : 0,
    };
    if (s.kind === "both") both = obj;
    else ema65 = obj;
  }

  if (both && ema65 && both.dir === ema65.dir) ema65 = null;

  const filtBoth = ev.filtBoth.filter((d) => d >= weekStart && d <= latestClosedDate).length;
  const filt65 = ev.filt65.filter((d) => d >= weekStart && d <= latestClosedDate).length;
  return { both, ema65, filtBoth, filt65 };
}

/** Pack signal + stock metadata + volume stats + retest limit/SL into compact positional array. */
export function packRow(stock, sig, chg, volStats = null) {
  return [
    stock[0],
    stock[1],
    stock[2],
    stock[3],
    sig.dir,
    sig.at,
    sig.lastClose,
    sig.tmeo,
    sig.tmeoNow,
    sig.p,
    chg,
    sig.e65,
    sig.e300,
    sig.stillValid,
    volStats?.vol ?? null,
    volStats?.avgVol ?? null,
    volStats?.rvol ?? null,
    sig.limitEntry ?? null,
    sig.sl ?? null,
  ];
}

/** Scan a single stock across 4H and Daily (1H removed). */
export async function scanStock(stock, latestClosedDate, weekStart, hostIdx = 0, nowEpoch = Math.floor(Date.now() / 1000)) {
  const sym = stock[0];
  const [res1d, res1h] = await Promise.all([
    fetchYahooChart(sym, "2y", "1d", false, hostIdx),
    fetchYahooChart(sym, "700d", "1h", true, hostIdx + 1),
  ]);

  const out = {
    both: { "4h": null, "1d": null },
    ema65: { "4h": null, "1d": null },
    scanned: { "4h": 0, "1d": 0 },
    filtBoth: { "4h": 0, "1d": 0 },
    filt65: { "4h": 0, "1d": 0 },
  };

  let chg = null;
  const bars1d = parseDailyBars(res1d, latestClosedDate);
  const volStats = computeVolumeStats(bars1d);
  if (bars1d.length >= 2) {
    const prev = bars1d[bars1d.length - 2].c;
    const cur = bars1d[bars1d.length - 1].c;
    if (prev > 0) chg = r2(((cur / prev) - 1) * 100);
  }
  if (bars1d.length >= MIN_BARS) {
    out.scanned["1d"] = 1;
    const d = detectHASignals(bars1d, latestClosedDate, weekStart, "1d");
    out.filtBoth["1d"] = d.filtBoth;
    out.filt65["1d"] = d.filt65;
    if (d.both) out.both["1d"] = packRow(stock, d.both, chg, volStats);
    if (d.ema65) out.ema65["1d"] = packRow(stock, d.ema65, chg, volStats);
  }

  const bars4h = parse4HBars(res1h, latestClosedDate, nowEpoch);
  if (bars4h.length >= MIN_BARS) {
    out.scanned["4h"] = 1;
    const h4 = detectHASignals(bars4h, latestClosedDate, weekStart, "4h");
    out.filtBoth["4h"] = h4.filtBoth;
    out.filt65["4h"] = h4.filt65;
    if (h4.both) out.both["4h"] = packRow(stock, h4.both, chg, volStats);
    if (h4.ema65) out.ema65["4h"] = packRow(stock, h4.ema65, chg, volStats);
  }

  return out;
}

/**
 * Build interactive chart series for a single symbol on 1D or 4H:
 * Heikin Ashi OHLC, EMA 65, EMA 300, TMEO+Q (with quarterly dividers & running quarterly avg on Daily),
 * signal markers, 2-month default window index, and daily relative volume stats.
 */
export async function buildChartData(
  symbol,
  tf = "1d",
  latestClosedDate = null,
  weekStart = null,
  prefKind = null,
  prefDir = null
) {
  const isDaily = tf === "1d";
  const nowEpoch = Math.floor(Date.now() / 1000);
  const [res1d, res1h] = await Promise.all([
    fetchYahooChart(symbol, "2y", "1d", false, 0),
    isDaily ? Promise.resolve(null) : fetchYahooChart(symbol, "700d", "1h", true, 1),
  ]);

  const bars1d = parseDailyBars(res1d, latestClosedDate);
  const volStats = computeVolumeStats(bars1d);
  let chg = null;
  let lastPrice = null;
  if (bars1d.length >= 1) lastPrice = r2(bars1d[bars1d.length - 1].c);
  if (bars1d.length >= 2) {
    const prev = bars1d[bars1d.length - 2].c;
    if (prev > 0) chg = r2(((bars1d[bars1d.length - 1].c / prev) - 1) * 100);
  }

  const rawBars = isDaily ? bars1d : parse4HBars(res1h, latestClosedDate, nowEpoch);
  if (rawBars.length < 30) return null;

  const { ho, hh, hl, hc } = computeHeikinAshi(rawBars);
  const e65 = pineEma(hc, 65);
  const e300 = pineEma(hc, 300);
  const tmeo = computeTmeo(hc, TMEO_LOOKBACK, TMEO_SMOOTH);
  const ev = rawBars.length >= MIN_BARS ? evaluateBars(rawBars, tf) : { signals: [] };
  const atrArr = computeATR(rawBars, ATR_PERIOD);

  // Pick the active signal matching the requested filter (preferring current week) to plot Limit/SL/T1/T2 & ATR math
  let activeSig = null;
  for (let idx = ev.signals.length - 1; idx >= 0; idx--) {
    const s = ev.signals[idx];
    if (prefKind && s.kind !== prefKind) continue;
    if (prefDir && s.dir !== prefDir) continue;
    if (weekStart && s.date < weekStart) continue;
    activeSig = s;
    break;
  }
  // Fallback for Saved Stocks view (if starred from a prior week, pick latest matching signal in visible history)
  if (!activeSig && ev.signals.length) {
    for (let idx = ev.signals.length - 1; idx >= 0; idx--) {
      const s = ev.signals[idx];
      if (prefKind && s.kind !== prefKind) continue;
      if (prefDir && s.dir !== prefDir) continue;
      activeSig = s;
      break;
    }
  }

  let setup = null;
  if (activeSig) {
    const { i: si, dir, kind, entry, limitEntry, sl, atr: sigAtr, label } = activeSig;
    const atrVal = sigAtr || (Number.isNaN(atrArr[si]) ? 0 : r2(atrArr[si]));
    const origRisk = dir === "U" ? entry - sl : sl - entry;
    const risk = dir === "U" ? limitEntry - sl : sl - limitEntry;
    const cancelPx = dir === "U" ? entry + RETEST_CANCEL_R * origRisk : entry - RETEST_CANCEL_R * origRisk;
    const t1 = dir === "U" ? limitEntry + risk : limitEntry - risk;
    const t2 = dir === "U" ? limitEntry + 2 * risk : limitEntry - 2 * risk;
    const actualPullback = origRisk > 0 ? Math.abs(entry - limitEntry) / origRisk : RETEST_PULLBACK_FRAC;
    const atrClamped = actualPullback < RETEST_PULLBACK_FRAC - 0.005;

    // Evaluate live order state on bars strictly after signal bar
    let status = "PENDING";
    let fillDate = null;
    let fillTime = null;
    const signalTime = isDaily ? rawBars[si].date : rawBars[si].ts;
    const maxJ = Math.min(si + RETEST_MAX_BARS, rawBars.length - 1);
    for (let j = si + 1; j <= maxJ; j++) {
      const b = rawBars[j];
      if (dir === "U" ? b.o <= sl : b.o >= sl) {
        status = "STOPPED";
        fillDate = b.label;
        fillTime = isDaily ? b.date : b.ts;
        break;
      }
      if (dir === "U" ? b.l <= limitEntry : b.h >= limitEntry) {
        fillDate = b.label;
        fillTime = isDaily ? b.date : b.ts;
        if (dir === "U" ? b.l <= sl : b.h >= sl) {
          status = "STOPPED";
        } else {
          status = "FILLED";
          // Check if SL hit on a subsequent bar after fill
          for (let k = j + 1; k < rawBars.length; k++) {
            if (dir === "U" ? rawBars[k].l <= sl : rawBars[k].h >= sl) {
              status = "STOPPED";
              break;
            }
          }
        }
        break;
      }
      if (dir === "U" ? b.h >= cancelPx : b.l <= cancelPx) {
        status = "MISSED";
        break;
      }
    }
    const barsElapsed = rawBars.length - 1 - si;
    if (status === "PENDING" && barsElapsed >= RETEST_MAX_BARS) status = "EXPIRED";

    setup = {
      dir,
      kind,
      at: label,
      signalTime,
      fillTime,
      signalClose: r2(entry),
      limitEntry: r2(limitEntry),
      sl: r2(sl),
      t1: r2(t1),
      t2: r2(t2),
      cancelPx: r2(cancelPx),
      atr: r2(atrVal),
      minSlAtr: r2(RETEST_MIN_SL_ATR * atrVal),
      origRisk: r2(origRisk),
      risk: r2(risk),
      riskPct: limitEntry > 0 ? r2((risk / limitEntry) * 100) : null,
      riskAtr: atrVal > 0 ? r2(risk / atrVal) : null,
      pullbackPct: Math.round(actualPullback * 100),
      atrClamped,
      status,
      fillDate,
      barsElapsed,
      maxBars: RETEST_MAX_BARS,
    };
  }

  // Running quarterly average price & quarter start markers (Daily timeframe only, matching tmeo.pine)
  const qAvgAll = new Float64Array(rawBars.length);
  qAvgAll.fill(NaN);
  const quarterStartIdx = new Set();
  if (isDaily) {
    let prevQ = -1, qSum = 0, qCnt = 0;
    for (let i = 0; i < rawBars.length; i++) {
      const m = Number(rawBars[i].date.slice(5, 7));
      const q = Math.ceil(m / 3);
      if (q !== prevQ) {
        if (i > 0) quarterStartIdx.add(i);
        prevQ = q;
        qSum = 0;
        qCnt = 0;
      }
      qSum += hc[i];
      qCnt += 1;
      qAvgAll[i] = qSum / qCnt;
    }
  }

  const maxBars = isDaily ? 260 : 650;
  const startIdx = Math.max(0, rawBars.length - maxBars);

  // Determine 4-month lookback start index inside the sliced array
  const lastDateStr = rawBars[rawBars.length - 1].date;
  const [ly, lm, ld] = lastDateStr.split("-").map(Number);
  const cutoffDt = new Date(Date.UTC(ly, lm - 1, ld));
  cutoffDt.setUTCDate(cutoffDt.getUTCDate() - 124);
  const cutoffStr = cutoffDt.toISOString().slice(0, 10);

  const candles = [];
  const quarterStarts = [];
  let fourMonthIdx = 0;
  let foundCutoff = false;
  let prevTime = null;

  for (let i = startIdx; i < rawBars.length; i++) {
    const b = rawBars[i];
    const time = isDaily ? b.date : b.ts;
    if (prevTime !== null && time <= prevTime) continue;
    prevTime = time;

    const outIdx = candles.length;
    if (!foundCutoff && b.date >= cutoffStr) {
      fourMonthIdx = outIdx;
      foundCutoff = true;
    }
    if (quarterStartIdx.has(i)) quarterStarts.push(time);

    // Compact row: [0:time, 1:ho, 2:hh, 3:hl, 4:hc, 5:e65, 6:e300, 7:tmeo, 8:qAvg]
    candles.push([
      time,
      r2(ho[i]),
      r2(hh[i]),
      r2(hl[i]),
      r2(hc[i]),
      Number.isNaN(e65[i]) ? null : r2(e65[i]),
      Number.isNaN(e300[i]) ? null : r2(e300[i]),
      Number.isNaN(tmeo[i]) ? null : r2(tmeo[i]),
      isDaily && !Number.isNaN(qAvgAll[i]) ? r2(qAvgAll[i]) : null,
    ]);
  }

  const markers = [];
  for (const s of ev.signals) {
    if (s.i < startIdx) continue;
    const b = rawBars[s.i];
    const inWeek = !weekStart || s.date >= weekStart;
    markers.push({
      time: isDaily ? b.date : b.ts,
      dir: s.dir,
      kind: s.kind,
      inWeek,
      at: s.label,
      tmeo: s.tmeo,
    });
  }

  const lastTmeo = candles.length ? candles[candles.length - 1][7] : null;
  return {
    symbol,
    tf,
    lastDate: lastDateStr,
    lastPrice,
    chg,
    lastTmeo,
    ...volStats,
    fourMonthIdx,
    quarterStarts,
    markers,
    setup,
    candles,
  };
}

/** Scan a batch of stocks with bounded concurrency (4H + Daily). */
export async function scanBatch(stocks, latestClosedDate, weekStart, concurrency = 10) {
  const both = { "4h": [], "1d": [] };
  const ema65 = { "4h": [], "1d": [] };
  const scanned = { "4h": 0, "1d": 0 };
  const filtBoth = { "4h": 0, "1d": 0 };
  const filt65 = { "4h": 0, "1d": 0 };
  const nowEpoch = Math.floor(Date.now() / 1000);

  let cursor = 0;
  async function worker() {
    while (cursor < stocks.length) {
      const idx = cursor++;
      const res = await scanStock(stocks[idx], latestClosedDate, weekStart, idx, nowEpoch);
      for (const tf of ["4h", "1d"]) {
        scanned[tf] += res.scanned[tf];
        filtBoth[tf] += res.filtBoth[tf];
        filt65[tf] += res.filt65[tf];
        if (res.both[tf]) both[tf].push(res.both[tf]);
        if (res.ema65[tf]) ema65[tf].push(res.ema65[tf]);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, stocks.length) }, worker));

  return {
    both,
    ema65,
    scanned,
    filteredByTmeo: { both: filtBoth, ema65: filt65 },
  };
}
