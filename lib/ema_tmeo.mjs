// Shared pure-JS engine: Heikin Ashi + Pine-exact EMA 65/300 + Pine-exact TMEO (20, 5)
// Used identically by Vercel serverless functions (api/scan-batch.mjs) and CLI/GitHub Actions (scripts/scan_ema_tmeo.mjs).

export const MIN_BARS = 305;
export const TMEO_LOOKBACK = 20;
export const TMEO_SMOOTH = 5;
export const TMEO_LIMIT = 36;
export const ATR_PERIOD = 14;
export const BUFFER_ATR_MULT = 0.75;
export const BUFFER_MIN_PCT = { "1h": 0.0075, "4h": 0.0075, "1d": 0.01 };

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
  const dow = dt.getUTCDay(); // 0=Sun, 1=Mon..6=Sat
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
    // Daily timestamps from Yahoo are market-open ET (09:30 ET)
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
  const timer = setTimeout(() => ac.abort(), 12000);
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

/** Heikin Ashi open & close arrays from OHLC bar objects. */
export function computeHeikinAshi(bars) {
  const n = bars.length;
  const hc = new Float64Array(n);
  const ho = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const b = bars[i];
    hc[i] = (b.o + b.h + b.l + b.c) * 0.25;
    ho[i] = i === 0 ? (b.o + b.c) * 0.5 : (ho[i - 1] + hc[i - 1]) * 0.5;
  }
  return { ho, hc };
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
    const date = fmtETDate.format(new Date(ts[i] * 1000));
    if (date > latestClosedDate) continue;
    // Deduplicate same date (keep latest)
    if (bars.length && bars[bars.length - 1].date === date) {
      bars[bars.length - 1] = { date, label: date, o, h, l, c };
    } else {
      bars.push({ date, label: date, o, h, l, c });
    }
  }
  return bars;
}

/**
 * Parse Yahoo 1H (includePrePost=true) chart result into strictly closed 1H and 4H bars.
 * - Drops any bar dated > latestClosedDate (today's movement excluded until market closes at 16:00 ET).
 * - Even when latestClosedDate == todayET (post-16:05 ET), drops any bar whose closing time > nowEpoch
 *   so an open after-hours 1H or 4H candle is never evaluated before it closes.
 */
export function parseIntradayBars(res, latestClosedDate, nowEpoch = Math.floor(Date.now() / 1000)) {
  if (!res?.timestamp?.length) return { bars1h: [], bars4h: [] };
  const ts = res.timestamp;
  const q = res.indicators?.quote?.[0];
  if (!q) return { bars1h: [], bars4h: [] };

  const bars1h = [];
  const bars4h = [];
  let cur4Key = null;

  for (let i = 0; i < ts.length; i++) {
    const o = q.open?.[i], h = q.high?.[i], l = q.low?.[i], c = q.close?.[i];
    if (o == null || h == null || l == null || c == null || o <= 0 || c <= 0) continue;
    const tSec = ts[i];
    const et = getETParts(tSec);
    if (et.date > latestClosedDate) continue;
    // Skip irregular live-tick candle or unclosed 1H bar:
    // Regular bars start at :30 (last 60m, except 15:30 lasts 30m); pre/post start at :00 (09:00 lasts 30m)
    if (et.min !== 0 && et.min !== 30) continue;
    const dur1h = (et.hour === 9 && et.min === 0) || (et.hour === 15 && et.min === 30) ? 1800 : 3600;
    if (tSec + dur1h > nowEpoch) continue;

    bars1h.push({ date: et.date, label: et.str, o, h, l, c });

    // TradingView ETH 4H blocks: 04:00, 08:00, 12:00, 16:00 ET (each spans 4 hours)
    const blk = Math.floor(et.hour / 4) * 4;
    const key = `${et.date}|${blk}`;
    // Exact block end check: block ends at (blk + 4):00 ET -> approx check via timestamp diff from start
    const blkEndOffsetSec = ((blk + 4) - et.hour) * 3600 - et.min * 60;
    const blkClosed = tSec + blkEndOffsetSec <= nowEpoch || et.date < latestClosedDate;

    if (key !== cur4Key) {
      cur4Key = key;
      bars4h.push({
        date: et.date,
        label: `${et.date} ${String(blk).padStart(2, "0")}:00`,
        o, h, l, c,
        closed: blkClosed,
      });
    } else {
      const last = bars4h[bars4h.length - 1];
      if (h > last.h) last.h = h;
      if (l < last.l) last.l = l;
      last.c = c;
      last.closed = last.closed && blkClosed;
    }
  }

  // Drop trailing 4H block if still forming (e.g. 16:00-20:00 ET at 17:00 ET)
  while (bars4h.length && !bars4h[bars4h.length - 1].closed) {
    bars4h.pop();
  }

  return { bars1h, bars4h };
}

const r2 = (x) => Math.round(x * 100) / 100;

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

/**
 * Detect Heikin Ashi EMA 65/300 & EMA 65-only crosses (both UP and DOWN) within [weekStart, latestClosedDate].
 * Buffer = max(0.75 * ATR(14), minPct) with two-sided hysteresis (Schmitt trigger):
 * - Both EMAs UP:   requires EMA 65 < EMA 300 (climbing from below both through both) + bullish HA + TMEO <= 36.
 * - Both EMAs DOWN: requires EMA 65 > EMA 300 (dropping from above both through both) + bearish HA + TMEO >= -36.
 * - 65 EMA Only:    same +/- buf hysteresis around EMA 65 without duplicating a same-direction Both cross;
 *                   TMEO <= 36 (UP) / TMEO >= -36 (DOWN).
 */
export function detectHASignals(bars, latestClosedDate, weekStart, tf = "1d") {
  const n = bars.length;
  if (n < MIN_BARS) {
    return { both: null, ema65: null, filtBoth: 0, filt65: 0 };
  }

  const { ho, hc } = computeHeikinAshi(bars);
  const e65 = pineEma(hc, 65);
  const e300 = pineEma(hc, 300);
  const tmeo = computeTmeo(hc, TMEO_LOOKBACK, TMEO_SMOOTH);
  const atr = computeATR(bars, ATR_PERIOD);
  const minPct = BUFFER_MIN_PCT[tf] ?? 0.0075;
  const bufAt = (i, ref) => Math.max(ref * minPct, (Number.isNaN(atr[i]) ? 0 : atr[i]) * BUFFER_ATR_MULT);

  const lastClose = bars[n - 1].c;
  const lastHC = hc[n - 1];
  const lastE65 = e65[n - 1];
  const lastE300 = e300[n - 1];
  const lastTmeo = Number.isNaN(tmeo[n - 1]) ? null : r2(tmeo[n - 1]);

  let both = null;
  let ema65 = null;
  let filtBoth = 0;
  let filt65 = 0;

  // Initialize buffered hysteresis state at the first valid EMA 300 bar (index 299)
  const hi299 = Math.max(e65[299], e300[299]);
  const lo299 = Math.min(e65[299], e300[299]);
  let armUp = hc[299] < lo299 - bufAt(299, lo299);
  let armDn = hc[299] > hi299 + bufAt(299, hi299);
  let arm65Up = hc[299] < e65[299] - bufAt(299, e65[299]);
  let arm65Dn = hc[299] > e65[299] + bufAt(299, e65[299]);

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

    // Always advance arming state on every historical bar (even outside window or if TMEO blocks)
    if (rawUpBoth) armUp = false;
    if (rawDnBoth) armDn = false;
    if (belowBoth) armUp = true;
    if (aboveBoth) armDn = true;

    if (rawUp65) arm65Up = false;
    if (rawDn65) arm65Dn = false;
    if (below65) arm65Up = true;
    if (above65) arm65Dn = true;

    const b = bars[i];
    if (i < MIN_BARS || b.date < weekStart || b.date > latestClosedDate) continue;
    const tm = tmeo[i];
    if (Number.isNaN(tm)) continue;

    const bullishHA = cNow > oNow;
    const bearishHA = cNow < oNow;

    // Both-EMA reversal alignment: UP requires EMA 65 < EMA 300; DOWN requires EMA 65 > EMA 300
    const upBoth = rawUpBoth && aNow < bNow && bullishHA;
    const dnBoth = rawDnBoth && aNow > bNow && bearishHA;
    const up65 = !upBoth && rawUp65 && bullishHA;
    const dn65 = !dnBoth && rawDn65 && bearishHA;

    if (upBoth) {
      if (tm > TMEO_LIMIT) {
        filtBoth++;
      } else {
        both = {
          dir: "U",
          at: b.label,
          lastClose: b.date === latestClosedDate ? 1 : 0,
          tmeo: r2(tm),
          tmeoNow: lastTmeo,
          p: r2(lastClose),
          e65: r2(lastE65),
          e300: r2(lastE300),
          stillValid: lastHC > lastE65 && lastHC > lastE300 ? 1 : 0,
        };
      }
    } else if (dnBoth) {
      if (tm < -TMEO_LIMIT) {
        filtBoth++;
      } else {
        both = {
          dir: "D",
          at: b.label,
          lastClose: b.date === latestClosedDate ? 1 : 0,
          tmeo: r2(tm),
          tmeoNow: lastTmeo,
          p: r2(lastClose),
          e65: r2(lastE65),
          e300: r2(lastE300),
          stillValid: lastHC < lastE65 && lastHC < lastE300 ? 1 : 0,
        };
      }
    } else if (up65) {
      if (tm > TMEO_LIMIT) {
        filt65++;
      } else {
        ema65 = {
          dir: "U",
          at: b.label,
          lastClose: b.date === latestClosedDate ? 1 : 0,
          tmeo: r2(tm),
          tmeoNow: lastTmeo,
          p: r2(lastClose),
          e65: r2(lastE65),
          e300: r2(lastE300),
          stillValid: lastHC > lastE65 ? 1 : 0,
        };
      }
    } else if (dn65) {
      if (tm < -TMEO_LIMIT) {
        filt65++;
      } else {
        ema65 = {
          dir: "D",
          at: b.label,
          lastClose: b.date === latestClosedDate ? 1 : 0,
          tmeo: r2(tm),
          tmeoNow: lastTmeo,
          p: r2(lastClose),
          e65: r2(lastE65),
          e300: r2(lastE300),
          stillValid: lastHC < lastE65 ? 1 : 0,
        };
      }
    }
  }

  // Keep "65 EMA Only" mutually exclusive with "Both 65 & 300" for the same direction/timeframe
  if (both && ema65 && both.dir === ema65.dir) ema65 = null;

  return { both, ema65, filtBoth, filt65 };
}

/** Pack signal + stock metadata into compact positional array for low memory & fast JSON. */
export function packRow(stock, sig, chg) {
  // stock = [t, n, mc, sec]
  // row   = [t, n, mc, sec, dir, at, isLastClose, tmeo, tmeoNow, price, chg, e65, e300, stillValid]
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
  ];
}

/** Scan a single stock across 1D, 1H, 4H and return compact matches + counters. */
export async function scanStock(stock, latestClosedDate, weekStart, hostIdx = 0, nowEpoch = Math.floor(Date.now() / 1000)) {
  const sym = stock[0];
  const [res1d, res1h] = await Promise.all([
    fetchYahooChart(sym, "2y", "1d", false, hostIdx),
    fetchYahooChart(sym, "700d", "1h", true, hostIdx + 1),
  ]);

  const out = {
    both: { "1h": null, "4h": null, "1d": null },
    ema65: { "1h": null, "4h": null, "1d": null },
    scanned: { "1h": 0, "4h": 0, "1d": 0 },
    filtBoth: { "1h": 0, "4h": 0, "1d": 0 },
    filt65: { "1h": 0, "4h": 0, "1d": 0 },
  };

  let chg = null;
  const bars1d = parseDailyBars(res1d, latestClosedDate);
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
    if (d.both) out.both["1d"] = packRow(stock, d.both, chg);
    if (d.ema65) out.ema65["1d"] = packRow(stock, d.ema65, chg);
  }

  const { bars1h, bars4h } = parseIntradayBars(res1h, latestClosedDate, nowEpoch);
  if (bars1h.length >= MIN_BARS) {
    out.scanned["1h"] = 1;
    const h1 = detectHASignals(bars1h, latestClosedDate, weekStart, "1h");
    out.filtBoth["1h"] = h1.filtBoth;
    out.filt65["1h"] = h1.filt65;
    if (h1.both) out.both["1h"] = packRow(stock, h1.both, chg);
    if (h1.ema65) out.ema65["1h"] = packRow(stock, h1.ema65, chg);
  }
  if (bars4h.length >= MIN_BARS) {
    out.scanned["4h"] = 1;
    const h4 = detectHASignals(bars4h, latestClosedDate, weekStart, "4h");
    out.filtBoth["4h"] = h4.filtBoth;
    out.filt65["4h"] = h4.filt65;
    if (h4.both) out.both["4h"] = packRow(stock, h4.both, chg);
    if (h4.ema65) out.ema65["4h"] = packRow(stock, h4.ema65, chg);
  }

  return out;
}

/** Scan a batch of stocks with bounded concurrency. */
export async function scanBatch(stocks, latestClosedDate, weekStart, concurrency = 10) {
  const both = { "1h": [], "4h": [], "1d": [] };
  const ema65 = { "1h": [], "4h": [], "1d": [] };
  const scanned = { "1h": 0, "4h": 0, "1d": 0 };
  const filtBoth = { "1h": 0, "4h": 0, "1d": 0 };
  const filt65 = { "1h": 0, "4h": 0, "1d": 0 };
  const nowEpoch = Math.floor(Date.now() / 1000);

  let cursor = 0;
  async function worker() {
    while (cursor < stocks.length) {
      const idx = cursor++;
      const res = await scanStock(stocks[idx], latestClosedDate, weekStart, idx, nowEpoch);
      for (const tf of ["1h", "4h", "1d"]) {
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
