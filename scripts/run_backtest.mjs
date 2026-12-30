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
  computeDailyRvolMap,
  computeRetestEntry,
  evaluateBars,
  fetchYahooChart,
  isCommonStock,
  MIN_BARS,
  MIN_RVOL_4H,
  MIN_RVOL_BY_TIER,
  parse4HBars,
  parseDailyBars,
  resolveClosedSession,
  RETEST_CANCEL_R,
  RETEST_MAX_BARS,
  RETEST_MIN_SL_ATR,
  RETEST_PULLBACK_FRAC,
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
 * Simulate one trade forward from signal bar `sig.i` using the ATR-Guarded Equilibrium Retest rule:
 * - Limit order placed after signal bar closes at `limitEntry` (45% pullback toward SL, keeping >= 1.5*ATR14 to SL).
 * - Valid for up to RETEST_MAX_BARS (20) bars; cancelled if price runs +1.5R before filling.
 * - Conservative execution: gap-through past SL on open OR touching both limit & SL on the fill bar counts as an immediate full SL loss;
 *   targets T1..T12 are only checked starting on the bar AFTER the fill bar, and same-bar target+SL tie breaks to SL.
 */
export function simulateTrade(bars, sig) {
  const { i, dir, entry, sl } = sig;
  const origRisk = dir === "U" ? entry - sl : sl - entry;
  if (origRisk <= 0 || origRisk / entry < MIN_RISK_PCT) return null;

  const limitPx = sig.limitEntry ?? computeRetestEntry(entry, sl, sig.atr ?? 0, dir);
  if (limitPx == null) return null;
  if (dir === "U" && (limitPx <= sl || limitPx >= entry)) return null;
  if (dir === "D" && (limitPx >= sl || limitPx <= entry)) return null;

  const risk = dir === "U" ? limitPx - sl : sl - limitPx;
  if (risk <= 0 || risk / limitPx < MIN_RISK_PCT) return null;

  // Wait up to RETEST_MAX_BARS for limit fill
  let fillBarIdx = -1;
  const maxBar = Math.min(i + RETEST_MAX_BARS, bars.length - 2);
  for (let j = i + 1; j <= maxBar; j++) {
    const b = bars[j];
    // Honest gap-through-SL loss (limit order fills on open past SL)
    if (dir === "U" ? b.o <= sl : b.o >= sl) {
      return {
        dir,
        slPct: (risk / limitPx) * 100,
        slBeforeT1: true,
        slDays: 0,
        openBeforeT1: false,
        hitDays: new Array(MAX_R + 1).fill(null),
      };
    }
    const touchedLimit = dir === "U" ? b.l <= limitPx : b.h >= limitPx;
    if (touchedLimit) {
      // Conservative same-bar SL check: if fill bar also reaches SL, count as full stop-out loss
      if (dir === "U" ? b.l <= sl : b.h >= sl) {
        return {
          dir,
          slPct: (risk / limitPx) * 100,
          slBeforeT1: true,
          slDays: 0,
          openBeforeT1: false,
          hitDays: new Array(MAX_R + 1).fill(null),
        };
      }
      fillBarIdx = j;
      break;
    }
    // Cancel pending limit order if price already ran +1.5R without pulling back
    if (dir === "U" ? b.h >= entry + RETEST_CANCEL_R * origRisk : b.l <= entry - RETEST_CANCEL_R * origRisk) {
      return null;
    }
  }
  if (fillBarIdx === -1) return null;

  const entryTs = bars[fillBarIdx].ts;
  const targets = new Float64Array(MAX_R + 1);
  for (let k = 1; k <= MAX_R; k++) {
    targets[k] = dir === "U" ? limitPx + k * risk : limitPx - k * risk;
  }

  const hitDays = new Array(MAX_R + 1).fill(null);
  let slHit = false;
  let slDays = null;

  for (let j = fillBarIdx + 1; j < bars.length; j++) {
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
    slPct: (risk / limitPx) * 100,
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
    sdSlPct: slPctStats.sd,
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
  const day = 86400;
  // 1. Long trade fills at 45% pullback limit (entry=100, sl=90 -> limit=95.5, newRisk=5.5 -> T1=101, T2=106.5, T3=112)
  const bars = [
    { ts: 0 * day, o: 100, h: 101, l: 99, c: 100 },
    { ts: 1 * day, o: 99, h: 99.5, l: 95, c: 97 },      // fills limit at 95.5 on day 1 (does NOT hit SL 90)
    { ts: 4 * day, o: 97, h: 102, l: 96, c: 101 },      // hits T1 (101) at +3 days from fill
    { ts: 8 * day, o: 101, h: 107, l: 100, c: 106 },    // hits T2 (106.5) at +7 days from fill
    { ts: 11 * day, o: 105, h: 115, l: 89, c: 91 },     // touches BOTH T3 (112) and SL (89) -> conservative: SL hits first!
    { ts: 15 * day, o: 95, h: 150, l: 95, c: 150 },     // after SL, must not count
  ];
  const t1 = simulateTrade(bars, { i: 0, dir: "U", entry: 100, sl: 90, atr: 2 });
  assert.equal(t1.slBeforeT1, false);
  assert.equal(t1.hitDays[1], 3);
  assert.equal(t1.hitDays[2], 7);
  assert.equal(t1.hitDays[3], null, "Conservative same-bar SL must prevent T3");

  // 2. Honest loss when fill bar touches both limit (95.5) and SL (90)
  const barsSameBarSL = [
    { ts: 0 * day, o: 100, h: 101, l: 99, c: 100 },
    { ts: 1 * day, o: 99, h: 105, l: 89, c: 104 },
    { ts: 2 * day, o: 104, h: 120, l: 103, c: 118 },
  ];
  const t2 = simulateTrade(barsSameBarSL, { i: 0, dir: "U", entry: 100, sl: 90, atr: 2 });
  assert.equal(t2.slBeforeT1, true, "Same-bar limit+SL touch must count as honest loss");
  assert.equal(t2.hitDays[1], null);

  // 3. Cancel when price runs +1.5R without pulling back
  const barsRun = [
    { ts: 0 * day, o: 100, h: 101, l: 99, c: 100 },
    { ts: 1 * day, o: 101, h: 116, l: 100, c: 115 },    // hits 100 + 1.5*10 = 115 -> cancels limit
    { ts: 2 * day, o: 115, h: 115, l: 94, c: 96 },      // later dip must NOT fill
    { ts: 3 * day, o: 96, h: 120, l: 95, c: 118 },
  ];
  assert.equal(simulateTrade(barsRun, { i: 0, dir: "U", entry: 100, sl: 90, atr: 2 }), null);

  // 4. Reject ultra-tight stop below 1.5*ATR noise floor
  assert.equal(computeRetestEntry(100, 98, 2, "U"), null, "Must reject risk <= 1.5*ATR14");

  // 5. Short trade fills at 45% upward pullback (entry=100, sl=120 -> limit=109, risk=11 -> T1=98, T2=87)
  const barsSh = [
    { ts: 0 * day, o: 100, h: 101, l: 99, c: 100 },
    { ts: 1 * day, o: 102, h: 110, l: 101, c: 105 },    // fills limit at 109
    { ts: 6 * day, o: 105, h: 106, l: 97, c: 98 },      // hits T1 (98) at +5d
    { ts: 13 * day, o: 98, h: 99, l: 85, c: 86 },       // hits T2 (87) at +12d
  ];
  const t3 = simulateTrade(barsSh, { i: 0, dir: "D", entry: 100, sl: 120, atr: 3 });
  assert.equal(t3.slBeforeT1, false);
  assert.equal(t3.hitDays[1], 5);
  assert.equal(t3.hitDays[2], 12);

  // 6. Local HA body SL ignores lower wick and attaches limitEntry
  const synth = [];
  for (let i = 0; i < 360; i++) {
    let c = 100;
    if (i >= 305 && i < 340) c = 94 + (i % 2 === 0 ? 1 : -1);
    else if (i === 340) c = 98;
    else if (i === 341) c = 102.5;
    else if (i >= 342) c = 104 + (i - 342) * 0.5;
    const l = i === 320 ? 70 : c - 0.5;
    synth.push({ ts: i * day, date: new Date(Date.UTC(2024, 0, 1 + i)).toISOString().slice(0, 10), label: "", o: c, h: c + 0.5, l, c });
  }
  const ev = evaluateBars(synth, "1d");
  const upBoth = ev.signals.find((s) => s.kind === "both" && s.dir === "U");
  assert(upBoth, "Expected Both UP signal in synthetic test");
  assert(upBoth.sl > 85, `SL should be at HA body (~88-93), not raw wick (70); got ${upBoth.sl}`);
  assert(upBoth.limitEntry < upBoth.entry && upBoth.limitEntry > upBoth.sl, "limitEntry must sit between SL and signal close");
  console.log(`selfTest OK (synthetic Both UP close=${upBoth.entry}, limitEntry=${upBoth.limitEntry}, HA-body SL=${upBoth.sl})`);
}

async function main() {
  if (process.argv.includes("--test")) {
    selfTest();
    return;
  }

  const outFile = process.argv[2] || "backtest_data.json";
  const totalTarget = Number(process.argv[3] || 500);
  const t0 = Date.now();

  const universe = JSON.parse(readFileSync("universe.json", "utf8")).filter((x) => isCommonStock(x[0], x[1]));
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
        const rvolByDate = computeDailyRvolMap(bars1d, 20);

        // Guard race condition on quota increment
        if (analyzed[tier.key] >= tier.target) return;
        analyzed[tier.key]++;
        totalDone++;

        const recordAll = (bars, ev, tfPrefix) => {
          const minRvol = tfPrefix === "4h" ? MIN_RVOL_4H : MIN_RVOL_BY_TIER[tier.key];
          for (const sig of ev.signals) {
            // Entry is strictly after signal candle closes; require at least 1 subsequent bar
            if (sig.i + 1 >= bars.length) continue;
            // Enforce minimum Daily RVOL (20D) on signal session (4H >= 1.70x all caps; Daily per-tier)
            const sigRvol = rvolByDate.get(sig.date);
            if (sigRvol == null || sigRvol < minRvol) continue;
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
    rvolMin4h: MIN_RVOL_4H,
    rvolMinByTier: MIN_RVOL_BY_TIER,
    rules: {
      candles: "Heikin Ashi",
      entry: `ATR-Guarded Equilibrium Retest: limit at min(${Math.round(RETEST_PULLBACK_FRAC * 100)}% of R, R - ${RETEST_MIN_SL_ATR}×ATR14) toward SL; valid ${RETEST_MAX_BARS} bars; cancelled at +${RETEST_CANCEL_R}R`,
      rvol: `4H: Daily RVOL (20D) >= ${MIN_RVOL_4H.toFixed(2)}x (all caps) · Daily: Small >= ${MIN_RVOL_BY_TIER.small.toFixed(2)}x / Mid & Large >= ${MIN_RVOL_BY_TIER.mid.toFixed(2)}x (common stocks & ADRs only)`,
      sl: "Local swing bottom HA body (no wick) for Long; local swing top HA body (no wick) for Short; requires initial R > 1.5×ATR14",
      targets: "T1 (1:1) through T12 (12:1) multiples of post-retest SL risk",
      tmeo: "Long <= +36, Short >= -36",
      buffer: "max(0.75 * ATR14, 0.75% 4H / 1.0% Daily)",
      sameBarTieBreak: "Conservative (gap past SL or fill-bar SL touch = immediate full loss; targets checked strictly after fill bar)",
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
