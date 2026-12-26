// 500-stock historical backtest for all 4 filters:
//   1. 4H — Both EMAs (65 & 300)
//   2. 4H — 65 EMA Only
//   3. Daily — Both EMAs (65 & 300)
//   4. Daily — 65 EMA Only
//
// Stop Loss: local bottom Heikin Ashi candle body (without wick) for Longs; local top HA body for Shorts.
// Targets: T1 (1:1) through T12 (12:1) measured in multiples of initial stop-loss risk, evaluated on real OHLC.
// Conservative rule: if SL and an unreached target both touch on the same bar, SL hits first.
// Stratified across Small ($500M-$2B), Mid ($2B-$10B), and Large ($10B+) market cap until 500 stocks complete.
//
// Usage:
//   node scripts/run_backtest.mjs --test
//   node scripts/run_backtest.mjs [outFile] [targetStocks=500]
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import {
  evaluateBars,
  fetchYahooChart,
  MIN_BARS,
  parse4HBars,
  parseDailyBars,
  resolveClosedSession,
} from "../lib/ema_tmeo.mjs";

const MAX_R = 12;
const MIN_RISK_PCT = 0.0025; // ignore degenerate <0.25% SL distance

const r1 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 10) / 10);
const r2 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100);

function meanSd(arr) {
  const n = arr.length;
  if (n === 0) return { avg: null, sd: null };
  let sum = 0;
  for (let i = 0; i < n; i++) sum += arr[i];
  const avg = sum / n;
  if (n < 2) return { avg: r1(avg), sd: 0 };
  let sq = 0;
  for (let i = 0; i < n; i++) {
    const d = arr[i] - avg;
    sq += d * d;
  }
  return { avg: r1(avg), sd: r1(Math.sqrt(sq / (n - 1))) };
}

function median(arr) {
  if (!arr.length) return null;
  const s = arr.slice().sort((a, b) => a - b);
  const m = s.length >> 1;
  return r2(s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2);
}

/**
 * Simulate one trade forward from signal bar `sig.i` using real OHLC high/low.
 * SL stays fixed at `sig.sl`; tracks first bar reaching each T1..T12 BEFORE SL is hit.
 */
export function simulateTrade(bars, sig) {
  const { i, dir, entry, sl } = sig;
  const risk = dir === "U" ? entry - sl : sl - entry;
  if (risk <= 0 || risk / entry < MIN_RISK_PCT) return null;

  const entryTs = bars[i].ts;
  const targets = new Float64Array(MAX_R + 1);
  for (let k = 1; k <= MAX_R; k++) {
    targets[k] = dir === "U" ? entry + k * risk : entry - k * risk;
  }

  const hitDays = new Array(MAX_R + 1).fill(null);
  let slHit = false;
  let slDays = null;

  for (let j = i + 1; j < bars.length; j++) {
    const b = bars[j];
    const days = Math.max(0, (b.ts - entryTs) / 86400);

    // Conservative execution: if SL is hit on bar j, trade closes before checking new targets on bar j
    const touchedSL = dir === "U" ? b.l <= sl : b.h >= sl;
    if (touchedSL) {
      slHit = true;
      slDays = days;
      break;
    }

    for (let k = 1; k <= MAX_R; k++) {
      if (hitDays[k] !== null) continue;
      const tgt = targets[k];
      if (tgt <= 0) continue; // stocks cannot drop below $0 on shorts
      if (dir === "U" ? b.h >= tgt : b.l <= tgt) {
        hitDays[k] = days;
      }
    }
  }

  const reachedT1 = hitDays[1] !== null;
  return {
    dir,
    slPct: (risk / entry) * 100,
    slBeforeT1: slHit && !reachedT1,
    slDays: slHit && !reachedT1 ? slDays : null,
    openBeforeT1: !slHit && !reachedT1,
    hitDays,
  };
}

function makeBucket() {
  return {
    n: 0,
    slBeforeT1: 0,
    openBeforeT1: 0,
    slDays: [],
    slPcts: [],
    tDays: Array.from({ length: MAX_R + 1 }, () => []),
  };
}

function addTrade(bucket, tr) {
  bucket.n++;
  bucket.slPcts.push(tr.slPct);
  if (tr.slBeforeT1) {
    bucket.slBeforeT1++;
    if (tr.slDays !== null) bucket.slDays.push(tr.slDays);
  } else if (tr.openBeforeT1) {
    bucket.openBeforeT1++;
  }
  for (let k = 1; k <= MAX_R; k++) {
    if (tr.hitDays[k] !== null) bucket.tDays[k].push(tr.hitDays[k]);
  }
}

function finalizeBucket(b) {
  const n = b.n;
  const slStats = meanSd(b.slDays);
  const slPctStats = meanSd(b.slPcts);
  const targets = [];
  for (let k = 1; k <= MAX_R; k++) {
    const hits = b.tDays[k].length;
    const ds = meanSd(b.tDays[k]);
    targets.push({
      r: k,
      hits,
      pct: n ? r1((hits / n) * 100) : 0,
      avgDays: ds.avg,
      sdDays: ds.sd,
    });
  }
  return {
    n,
    slBeforeT1: b.slBeforeT1,
    slBeforeT1Pct: n ? r1((b.slBeforeT1 / n) * 100) : 0,
    slBeforeT1AvgDays: slStats.avg,
    slBeforeT1SdDays: slStats.sd,
    openBeforeT1: b.openBeforeT1,
    openBeforeT1Pct: n ? r1((b.openBeforeT1 / n) * 100) : 0,
    avgSlPct: slPctStats.avg,
    medianSlPct: median(b.slPcts),
    targets,
  };
}

/** Order items across the full cap range via low-discrepancy interleaving so backups stay evenly stratified. */
function interleaveOrder(arr) {
  const n = arr.length;
  if (n <= 1) return arr.slice();
  const used = new Uint8Array(n);
  const out = [];
  // Take evenly spaced passes (stride halves each round)
  for (let step = Math.max(1, Math.floor(n / 200)); step >= 1; step = Math.floor(step / 2)) {
    for (let i = 0; i < n; i += step) {
      if (!used[i]) {
        used[i] = 1;
        out.push(arr[i]);
      }
    }
    if (step === 1) break;
  }
  return out;
}

function selfTest() {
  // 1. Test Long trade hitting T1, T2, then stopping out before T3
  const day = 86400;
  const bars = [
    { ts: 0 * day, o: 100, h: 101, l: 99, c: 100 },      // entry=100, sl=90 -> risk=10 -> T1=110, T2=120, T3=130
    { ts: 3 * day, o: 102, h: 112, l: 98, c: 111 },      // hits T1 at 3 days
    { ts: 7 * day, o: 111, h: 121, l: 109, c: 118 },     // hits T2 at 7 days
    { ts: 10 * day, o: 115, h: 135, l: 89, c: 91 },      // touches BOTH T3 (135) and SL (89) -> conservative: SL hits first!
    { ts: 15 * day, o: 95, h: 150, l: 95, c: 150 },      // after SL, must not count
  ];
  const t1 = simulateTrade(bars, { i: 0, dir: "U", entry: 100, sl: 90 });
  assert.equal(t1.slBeforeT1, false);
  assert.equal(t1.hitDays[1], 3);
  assert.equal(t1.hitDays[2], 7);
  assert.equal(t1.hitDays[3], null, "Conservative same-bar SL must prevent T3");
  assert.equal(t1.hitDays[4], null);

  // 2. Test SL before T1
  const barsSL = [
    { ts: 0 * day, o: 100, h: 101, l: 99, c: 100 },
    { ts: 2 * day, o: 99, h: 105, l: 89, c: 91 },
  ];
  const t2 = simulateTrade(barsSL, { i: 0, dir: "U", entry: 100, sl: 90 });
  assert.equal(t2.slBeforeT1, true);
  assert.equal(t2.slDays, 2);
  assert.equal(t2.hitDays[1], null);

  // 3. Test Short trade with 20% SL (T1=80..T4=20 valid, T5=0 unreachable)
  const barsSh = [
    { ts: 0 * day, o: 100, h: 101, l: 99, c: 100 }, // entry=100, sl=120 -> risk=20
    { ts: 5 * day, o: 95, h: 100, l: 78, c: 80 },   // hits T1 (80)
    { ts: 12 * day, o: 80, h: 82, l: 55, c: 60 },   // hits T2 (60)
  ];
  const t3 = simulateTrade(barsSh, { i: 0, dir: "D", entry: 100, sl: 120 });
  assert.equal(t3.slBeforeT1, false);
  assert.equal(t3.hitDays[1], 5);
  assert.equal(t3.hitDays[2], 12);
  assert.equal(t3.hitDays[5], null);

  // 4. Test local HA body SL ignores lower wick
  const synth = [];
  for (let i = 0; i < 360; i++) {
    let c = 100;
    if (i >= 305 && i < 340) c = 94 + (i % 2 === 0 ? 1 : -1);
    else if (i === 340) c = 98;
    else if (i === 341) c = 102.5;
    else if (i >= 342) c = 104 + (i - 342) * 0.5;
    // Add deep lower wick on bar 320 (l = 70) while body stays around 93-95
    const l = i === 320 ? 70 : c - 0.5;
    synth.push({ ts: i * day, date: new Date(Date.UTC(2024, 0, 1 + i)).toISOString().slice(0, 10), label: "", o: c, h: c + 0.5, l, c });
  }
  const ev = evaluateBars(synth, "1d");
  const upBoth = ev.signals.find((s) => s.kind === "both" && s.dir === "U");
  assert(upBoth, "Expected Both UP signal in synthetic test");
  assert(upBoth.sl > 85, `SL should be at HA body (~88-93), not raw wick (70); got ${upBoth.sl}`);
  console.log(`selfTest OK (synthetic Both UP entry=${upBoth.entry}, HA-body SL=${upBoth.sl.toFixed(2)})`);
}

async function main() {
  if (process.argv.includes("--test")) {
    selfTest();
    return;
  }

  const outFile = process.argv[2] || "backtest_data.json";
  const totalTarget = Number(process.argv[3] || 500);
  const t0 = Date.now();

  const universe = JSON.parse(readFileSync("universe.json", "utf8"));
  const sess = await resolveClosedSession();
  const nowEpoch = Math.floor(Date.now() / 1000);

  // Exact stratified targets: Small ($500M-$2B), Mid ($2B-$10B), Large ($10B+)
  const tLarge = Math.ceil(totalTarget / 3);
  const tMid = Math.ceil((totalTarget - tLarge) / 2);
  const tSmall = totalTarget - tLarge - tMid;

  const tiers = [
    { key: "large", label: "Large Cap ($10B+)", target: tLarge, pool: interleaveOrder(universe.filter((x) => x[2] >= 10000)) },
    { key: "mid", label: "Mid Cap ($2B–$10B)", target: tMid, pool: interleaveOrder(universe.filter((x) => x[2] >= 2000 && x[2] < 10000)) },
    { key: "small", label: "Small Cap ($500M–$2B)", target: tSmall, pool: interleaveOrder(universe.filter((x) => x[2] >= 500 && x[2] < 2000)) },
  ];

  const FILTER_KEYS = ["4h_both", "4h_ema65", "1d_both", "1d_ema65"];
  const stats = {};
  for (const fk of FILTER_KEYS) {
    stats[fk] = {
      long: { all: makeBucket(), small: makeBucket(), mid: makeBucket(), large: makeBucket() },
      short: { all: makeBucket(), small: makeBucket(), mid: makeBucket(), large: makeBucket() },
    };
  }

  const analyzed = { small: 0, mid: 0, large: 0 };
  const skipped = { small: 0, mid: 0, large: 0 };
  let totalDone = 0;

  console.log(
    `Starting ${totalTarget}-stock backtest (Small=${tSmall}, Mid=${tMid}, Large=${tLarge}) through closed session ${sess.latestClosedDate}...`
  );

  for (const tier of tiers) {
    let poolIdx = 0;
    let hostCounter = 0;
    const CONCURRENCY = 14;

    async function worker() {
      while (analyzed[tier.key] < tier.target && poolIdx < tier.pool.length) {
        const myIdx = poolIdx++;
        const stock = tier.pool[myIdx];
        const sym = stock[0];

        // Fetch 5y Daily and 700d 1H (for 4H) in parallel
        const [res1d, res1h] = await Promise.all([
          fetchYahooChart(sym, "5y", "1d", false, hostCounter++),
          fetchYahooChart(sym, "700d", "1h", true, hostCounter++),
        ]);

        // Re-check quota after await so we record EXACTLY tier.target stocks per tier
        if (analyzed[tier.key] >= tier.target) return;

        const bars1d = parseDailyBars(res1d, sess.latestClosedDate);
        const bars4h = parse4HBars(res1h, sess.latestClosedDate, nowEpoch);

        // Require sufficient history on BOTH timeframes so all 4 filters compare the exact same 500 stocks
        if (bars1d.length < MIN_BARS + 30 || bars4h.length < MIN_BARS + 30) {
          skipped[tier.key]++;
          continue;
        }

        const ev4h = evaluateBars(bars4h, "4h");
        const ev1d = evaluateBars(bars1d, "1d");

        // Guard race condition on quota increment
        if (analyzed[tier.key] >= tier.target) return;
        analyzed[tier.key]++;
        totalDone++;

        const recordAll = (bars, ev, tfPrefix) => {
          for (const sig of ev.signals) {
            // Entry is strictly after signal candle closes; require at least 1 subsequent bar
            if (sig.i + 1 >= bars.length) continue;
            const tr = simulateTrade(bars, sig);
            if (!tr) continue;
            const fk = `${tfPrefix}_${sig.kind}`;
            const dirKey = tr.dir === "U" ? "long" : "short";
            const g = stats[fk][dirKey];
            addTrade(g.all, tr);
            addTrade(g[tier.key], tr);
          }
        };

        recordAll(bars4h, ev4h, "4h");
        recordAll(bars1d, ev1d, "1d");

        if (totalDone % 25 === 0 || analyzed[tier.key] === tier.target) {
          const sec = ((Date.now() - t0) / 1000).toFixed(0);
          const cnt = (fk) => stats[fk].long.all.n + stats[fk].short.all.n;
          console.log(
            `${totalDone}/${totalTarget} (${sec}s) [L:${analyzed.large}/${tLarge} M:${analyzed.mid}/${tMid} S:${analyzed.small}/${tSmall}] | ` +
              `trades: 4h_both=${cnt("4h_both")}, 4h_65=${cnt("4h_ema65")}, 1d_both=${cnt("1d_both")}, 1d_65=${cnt("1d_ema65")}`
          );
        }
      }
    }

    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
    if (analyzed[tier.key] < tier.target) {
      throw new Error(`Tier ${tier.key} only analyzed ${analyzed[tier.key]}/${tier.target} stocks`);
    }
  }

  const filtersOut = {};
  for (const fk of FILTER_KEYS) {
    filtersOut[fk] = {
      long: {
        all: finalizeBucket(stats[fk].long.all),
        small: finalizeBucket(stats[fk].long.small),
        mid: finalizeBucket(stats[fk].long.mid),
        large: finalizeBucket(stats[fk].long.large),
      },
      short: {
        all: finalizeBucket(stats[fk].short.all),
        small: finalizeBucket(stats[fk].short.small),
        mid: finalizeBucket(stats[fk].short.mid),
        large: finalizeBucket(stats[fk].short.large),
      },
    };
  }

  const payload = {
    generatedAt: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
    asOf: sess.latestClosedDate,
    stocksAnalyzed: totalDone,
    tiers: {
      small: { label: "Small Cap ($500M–$2B)", count: analyzed.small },
      mid: { label: "Mid Cap ($2B–$10B)", count: analyzed.mid },
      large: { label: "Large Cap ($10B+)", count: analyzed.large },
    },
    skippedInsufficientHistory: skipped,
    historyWindow: { "4h": "~2 years (700d ETH)", "1d": "5 years" },
    rules: {
      candles: "Heikin Ashi",
      sl: "Local swing bottom HA body (no wick) for Long; local swing top HA body (no wick) for Short",
      targets: "T1 (1:1) through T12 (12:1) multiples of initial SL risk",
      tmeo: "Long <= +36, Short >= -36",
      buffer: "max(0.75 * ATR14, 0.75% 4H / 1.0% Daily)",
      sameBarTieBreak: "Conservative (SL hits before unreached targets on same bar)",
    },
    filters: filtersOut,
  };

  const jsonStr = JSON.stringify(payload);
  writeFileSync(outFile, jsonStr);
  console.log(
    `Done! Analyzed ${totalDone} stocks in ${((Date.now() - t0) / 1000).toFixed(1)}s -> ${outFile} (${(Buffer.byteLength(jsonStr) / 1024).toFixed(1)} KB)`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
