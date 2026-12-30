// CLI & GitHub Actions scanner: refreshes universe.json (>= $500M US stocks) & compact screener_data.json
// Strictly closed bars only (today excluded until 16:05 ET), Heikin Ashi EMA 65/300 & TMEO (20,5) filter, UP & DOWN crosses.
// Usage: node scripts/scan_ema_tmeo.mjs [outDir] [maxTickers]
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isCommonStock, resolveClosedSession, scanBatch, TMEO_LIMIT } from "../lib/ema_tmeo.mjs";

const MIN_MCAP = 500_000_000;
const NAS_URL = "https://api.nasdaq.com/api/screener/stocks?tableonly=true&limit=10000&download=true";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

async function fetchUniverse(fallbackPath) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 30000);
  try {
    const r = await fetch(NAS_URL, {
      headers: {
        "User-Agent": UA,
        Accept: "application/json, text/plain, */*",
        Origin: "https://www.nasdaq.com",
        Referer: "https://www.nasdaq.com/",
      },
      signal: ac.signal,
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j = await r.json();
    const rows = j?.data?.rows || [];
    const seen = new Set();
    const out = [];
    for (const row of rows) {
      const raw = String(row.symbol || "").trim();
      if (!raw || raw.includes("^") || raw.includes(" ")) continue;
      const sym = raw.replace("/", "-");
      if (!/^[A-Z]{1,5}(-[A-Z])?$/.test(sym) || seen.has(sym)) continue;
      const mc = Number(String(row.marketCap || "").replace(/,/g, "").trim());
      if (!Number.isFinite(mc) || mc < MIN_MCAP) continue;
      const rawName = String(row.name || sym).trim();
      if (!isCommonStock(sym, rawName)) continue;
      seen.add(sym);
      const name = rawName
        .replace(/\s+(Common Stock|Ordinary Shares|Class [A-Z].*)$/i, "")
        .trim()
        .slice(0, 56);
      const sec = String(row.sector || "Other").trim() || "Other";
      out.push([sym, name || sym, Math.round(mc / 1e6), sec]);
    }
    if (out.length < 1500) throw new Error(`Only ${out.length} stocks returned`);
    out.sort((a, b) => b[2] - a[2]);
    return out;
  } catch (err) {
    console.warn(`Nasdaq API fetch failed (${err.message}); falling back to cached universe.json`);
    if (fallbackPath && existsSync(fallbackPath)) {
      const cached = JSON.parse(readFileSync(fallbackPath, "utf8")).filter((x) => isCommonStock(x[0], x[1]));
      if (Array.isArray(cached) && cached.length >= 1500) return cached;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function sortRows(rows) {
  // Sort: highest recent/avg volume ratio (idx 16), latest closed session (idx 6), most recent timestamp (idx 5), market cap (idx 2)
  rows.sort(
    (a, b) =>
      (b[16] ?? -1) - (a[16] ?? -1) ||
      b[6] - a[6] ||
      String(b[5]).localeCompare(String(a[5])) ||
      b[2] - a[2]
  );
}

async function main() {
  const outDir = process.argv[2] || ".";
  const limit = process.argv[3] ? Number(process.argv[3]) : null;
  mkdirSync(outDir, { recursive: true });

  const t0 = Date.now();
  const fallbackUni = path.resolve("universe.json");
  let universe = await fetchUniverse(fallbackUni);
  if (!limit) {
    writeFileSync(path.join(outDir, "universe.json"), JSON.stringify(universe));
  } else {
    universe = universe.slice(0, limit);
  }

  const sess = await resolveClosedSession();
  console.log(
    `Universe: ${universe.length} stocks >= $500M | Closed session: ${sess.latestClosedDate} (week ${sess.weekStart}, ET now ${sess.nowETStr})`
  );

  const both = { "4h": [], "1d": [] };
  const ema65 = { "4h": [], "1d": [] };
  const scanned = { "4h": 0, "1d": 0 };
  const filtBoth = { "4h": 0, "1d": 0 };
  const filt65 = { "4h": 0, "1d": 0 };

  const CHUNK = 150;
  for (let i = 0; i < universe.length; i += CHUNK) {
    const slice = universe.slice(i, i + CHUNK);
    const res = await scanBatch(slice, sess.latestClosedDate, sess.weekStart, 18);
    for (const tf of ["4h", "1d"]) {
      scanned[tf] += res.scanned[tf];
      filtBoth[tf] += res.filteredByTmeo.both[tf];
      filt65[tf] += res.filteredByTmeo.ema65[tf];
      both[tf].push(...res.both[tf]);
      ema65[tf].push(...res.ema65[tf]);
    }
    const done = Math.min(i + CHUNK, universe.length);
    const sec = ((Date.now() - t0) / 1000).toFixed(0);
    console.log(
      `${done}/${universe.length} (${sec}s) | both[4h=${both["4h"].length},1d=${both["1d"].length}] 65only[4h=${ema65["4h"].length},1d=${ema65["1d"].length}]`
    );
  }

  for (const tf of ["4h", "1d"]) {
    sortRows(both[tf]);
    sortRows(ema65[tf]);
  }

  if (!limit && scanned["1d"] < 1500) {
    throw new Error(`Only ${scanned["1d"]} daily symbols scanned, refusing to overwrite`);
  }

  const payload = {
    v: 7,
    generatedAt: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
    latestClosedDate: sess.latestClosedDate,
    weekStart: sess.weekStart,
    todayET: sess.todayET,
    marketClosedToday: sess.marketClosedToday,
    minMarketCapM: 500,
    tmeoLimit: TMEO_LIMIT,
    universeCount: universe.length,
    scanned,
    filteredByTmeo: { both: filtBoth, ema65: filt65 },
    boxes: { both, ema65 },
  };

  const outFile = path.join(outDir, "screener_data.json");
  const jsonStr = JSON.stringify(payload);
  writeFileSync(outFile, jsonStr);
  console.log(
    `Wrote ${outFile} (${(Buffer.byteLength(jsonStr) / 1024).toFixed(1)} KB) in ${((Date.now() - t0) / 1000).toFixed(1)}s`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
