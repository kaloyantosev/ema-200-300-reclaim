// Build step: fetch every symbol's daily data from the sector-terminal repo, run the strategy, write summary.json.
// Usage: node build.mjs [localDataDir]   (no arg = fetch from GitHub)
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
const { runStrategy, resample, HORIZONS, WARMUP } = createRequire(import.meta.url)("./strategy.js");

const SRC = process.argv[2];
const RAW = "https://raw.githubusercontent.com/kaloyantosev/sector-terminal/main/public/data/";
const SKIP = new Set(["_IRX.json", "_TNX.json", "_VIX.json"]); // yields / volatility, not price trends
const SKIP_CAT = new Set(["Macro & Rates"]);
const load = async (p) => SRC ? JSON.parse(readFileSync(`${SRC}/${p}`, "utf8")) : (async () => {
  for (let t = 0; t < 3; t++) { const r = await fetch(RAW + p); if (r.ok) return r.json(); }
  throw new Error(`fetch failed: ${p}`);
})();

const r2 = (x, d) => x == null ? null : Math.round(x * 10 ** d) / 10 ** d;
const median = (x) => { const s = [...x].sort((a, b) => a - b), n = s.length; return n ? (s[(n - 1) >> 1] + s[n >> 1]) / 2 : null; };
const mean = (x) => x.length ? x.reduce((a, b) => a + b, 0) / x.length : null;
function stats(ev) {
  const out = {};
  for (const [k, n] of Object.entries(HORIZONS)) {
    const v = ev.filter((e) => e[k] != null), x = v.map((e) => e[k]);
    out[k] = { n: v.length, avg: r2(mean(x) * 100, 2), median: r2(median(x) * 100, 2),
      win: v.length ? r2(x.filter((y) => y > 0).length / v.length * 100, 1) : null,
      stopped: v.length ? r2(v.filter((e) => e.stopDay !== null && e.stopDay <= n).length / v.length * 100, 1) : null };
  }
  return out;
}
const quantile = (s, q) => { const p = (s.length - 1) * q, lo = Math.floor(p); return s[lo] + (s[Math.ceil(p)] - s[lo]) * (p - lo); };

// One index per industry (same rule as representatives() in backtest/ema_200_300_test.py): longest history wins
const ALIASES = { "Technology": "Information Technology", "Energy / Oil & Gas": "Energy", "Europe Financials": "Financials",
  "REITs": "Real Estate", "Real Estate ex-US": "Real Estate", "Housing / Real Estate": "Homebuilders" };
const uni = await load("universe.json");
const best = new Map();
for (const s of uni.sectors) {
  if (SKIP.has(s.file) || SKIP_CAT.has(s.category)) continue;
  const key = (s.category.startsWith("Macro") ? s.category : "equity") + "|" + (ALIASES[s.sector] ?? s.sector);
  if (!best.has(key) || s.start_date < best.get(key).start_date) best.set(key, s);
}
const list = [...best.values()];
// Screener: where each index stands now on daily, weekly and monthly candles (same rules on every timeframe).
// pos: "A" HA close above both EMAs, "B" below both, "2" below EMA 200 only, "3" below EMA 300 only.
// null: fewer than WARMUP + 2 candles on that timeframe (monthly needs about 25 years of history).
// chg: % price change over each heatmap period (trading days back; YTD = vs last close of the previous year).
const CHG = { "1D": 1, "1W": 5, "1M": 21, "3M": 63, "6M": 126, "1Y": 252 };
function changes(d) {
  const c = d.close, n = c.length - 1, out = {};
  for (const [k, b] of Object.entries(CHG)) out[k] = n - b >= 0 && c[n - b] > 0 ? r2((c[n] / c[n - b] - 1) * 100, 2) : null;
  const y = d.dates[n].slice(0, 4), j = d.dates.findLastIndex((t) => t.slice(0, 4) < y);
  out.YTD = j >= 0 && c[j] > 0 ? r2((c[n] / c[j] - 1) * 100, 2) : null;
  return out;
}
function screen(d) {
  const out = { chg: changes(d) };
  for (const tf of ["D", "W", "M"]) {
    const x = tf === "D" ? d : d[tf] ?? resample(d, tf), i = x.close.length - 1;  // stock files carry full-history W / M candles
    if (i <= WARMUP) { out[tf] = null; continue; }
    const r = runStrategy(x), hc = r.hc[i], a = r.e200[i], b = r.e300[i], last = r.events.at(-1);
    out[tf] = {
      pos: hc > a && hc > b ? "A" : hc < a && hc < b ? "B" : hc < a ? "2" : "3",
      st: r2((hc / a - 1) * 100, 2), gap: r2(Math.abs(a - b) / Math.min(a, b) * 100, 2),
      aL: r.armLong, aS: r.armShort, flat: r.tangled, asOf: x.dates[i],
      last: last ? { date: last.date, dir: last.dir, ago: i - last.i } : null,
    };
  }
  return out;
}
const results = await Promise.all(list.map(async (s) => {
  const d = await load("daily/" + s.file);
  return { s, ev: runStrategy(d).events, scr: screen(d), d };
}));
const a12 = (ev) => r2(mean(ev.filter((e) => e["12w"] != null).map((e) => e["12w"])) * 100, 2);
const symbols = [], all = [];
for (const { s, ev } of results) {
  const idx = symbols.length;
  ev.forEach((e) => { e.category = s.category; e.sym = idx; all.push(e); });
  const L = ev.filter((e) => e.dir === "long"), Sh = ev.filter((e) => e.dir === "short");
  symbols.push({ file: s.file, tv: s.tv_symbol, name: s.name, category: s.category, nL: L.length, aL: a12(L), nS: Sh.length, aS: a12(Sh) });
}
function block(ev) {
  const byCat = {};
  for (const e of ev) (byCat[e.category] ??= []).push(e);
  if (!ev.length) {
    return { total_signals: 0, stopped_ever: null, median_days_to_stop: null, all: stats([]), index_only: stats([]), categories: {}, gap: {} };
  }
  const gaps = ev.map((e) => e.gap).sort((a, b) => a - b), q1 = quantile(gaps, 1 / 3), q2 = quantile(gaps, 2 / 3);
  const terc = { tight: ev.filter((e) => e.gap <= q1), mid: ev.filter((e) => e.gap > q1 && e.gap <= q2), wide: ev.filter((e) => e.gap > q2) };
  return {
    total_signals: ev.length,
    stopped_ever: r2(ev.filter((e) => e.stopDay !== null).length / ev.length * 100, 1),
    median_days_to_stop: median(ev.filter((e) => e.stopDay !== null).map((e) => e.stopDay)),
    all: stats(ev),
    index_only: stats(ev.filter((e) => e.category === "Pure Sector Index")),
    categories: Object.fromEntries(Object.keys(byCat).sort().map((c) => [c, { signals: byCat[c].length, h: stats(byCat[c]) }])),
    gap: Object.fromEntries(Object.entries(terc).map(([k, g]) => [k, { signals: g.length,
      range: g.length ? [r2(Math.min(...g.map((e) => e.gap)) * 100, 2), r2(Math.max(...g.map((e) => e.gap)) * 100, 2)] : [null, null], h: stats(g) }])),
  };
}
const dates = all.map((e) => e.date).sort();
const summary = { asOf: uni.asOf, first: dates[0], last: dates.at(-1), total_signals: all.length,
  long: block(all.filter((e) => e.dir === "long")), short: block(all.filter((e) => e.dir === "short")), symbols };
writeFileSync(new URL("./summary.json", import.meta.url), JSON.stringify(summary));
// every signal for the calendar: [date, symbol index, +1 long / -1 short, return % per horizon (null = not yet), days to stop]
const pctR = (x) => x == null ? null : Math.round(x * 1000) / 10;
const events = all.slice().sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : a.sym - b.sym)
  .map((e) => [e.date, e.sym, e.dir === "long" ? 1 : -1, ...Object.keys(HORIZONS).map((k) => pctR(e[k])), e.stopDay]);
writeFileSync(new URL("./events.json", import.meta.url), JSON.stringify(events));
writeFileSync(new URL("./screener.json", import.meta.url), JSON.stringify(results.map((x) => x.scr)));  // same order as summary.symbols
// GitHub Pages serves the repo root: write the same page there, its scripts and data resolving to ema-cross/
if (SRC) {
  const page = readFileSync(new URL("./index.html", import.meta.url), "utf8");
  if (!page.includes("<head>")) throw new Error("index.html has no <head>");
  writeFileSync(new URL("../index.html", import.meta.url), page.replace("<head>", '<head>\n<base href="ema-cross/">'));
}
// Heatmap history: daily closes of every ETF / index on the S&P 500's last HEAT_DAYS sessions (carried forward over
// other markets' holidays), so the page can show any day's 1D...1Y change. Keys match the page's symbol keys.
const HEAT_DAYS = 520;  // ~1 year of slider days + a 1-year lookback
const master = (results.find((r) => r.s.file === "_GSPC.json") ?? results[0]).d.dates.slice(-HEAT_DAYS);
const heat = { dates: master, c: {} };
const addHeat = (key, d) => {
  let j = -1;
  heat.c[key] = master.map((t) => { while (j + 1 < d.dates.length && d.dates[j + 1] <= t) j++; return j < 0 ? null : d.close[j]; });
};
for (const { s, d } of results) addHeat("etf:" + s.file, d);

// US stocks and extra ETFs (scripts/fetch_stocks.py): screener rows only, no backtest or calendar. STOCKS=<dir> node build.mjs
if (process.env.STOCKS) {
  const dir = process.env.STOCKS, rows = [];
  for (const s of JSON.parse(readFileSync(`${dir}/_list.json`, "utf8"))) {
    const d = JSON.parse(readFileSync(`${dir}/${s.t}.json`, "utf8")), x = screen(d), type = s.type ?? "stock";
    if (!x.D) continue;
    rows.push({ file: s.t + ".json", tv: s.tv, name: s.n, type, category: s.cat ?? "US Stock", x });
    if (type === "etf") addHeat("etf:" + s.t + ".json", d);
  }
  writeFileSync(new URL("./stocks.json", import.meta.url), JSON.stringify(rows));
  console.log(`stocks.json: ${rows.filter((r) => r.type === "stock").length} stocks, ${rows.filter((r) => r.type === "etf").length} extra ETFs`);
}
writeFileSync(new URL("./heat.json", import.meta.url), JSON.stringify(heat));
console.log(`summary.json: ${symbols.length} symbols, ${summary.long.total_signals} long + ${summary.short.total_signals} short signals, data as of ${uni.asOf}`);
