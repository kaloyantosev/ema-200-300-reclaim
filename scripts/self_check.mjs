// Self-check for EMA Entry volume stats, chart payload (HA + EMA 65/300 + TMEO+Q), and API handlers
import assert from "node:assert/strict";
import { buildChartData, computeVolumeStats } from "../lib/ema_tmeo.mjs";
import { GET as chartGET } from "../api/chart.mjs";
import { GET as snapshotGET, POST as snapshotPOST } from "../api/snapshot.mjs";
import { GET as starsGET, PUT as starsPUT } from "../api/stars.mjs";

// 1. Unit check: computeVolumeStats
{
  assert.deepEqual(computeVolumeStats([]), { vol: null, avgVol: null, rvol: null });
  const bars = Array.from({ length: 21 }, (_, i) => ({ v: i === 20 ? 3000 : 1000 }));
  const s = computeVolumeStats(bars, 20);
  assert.equal(s.vol, 3000);
  assert.equal(s.avgVol, 1000);
  assert.equal(s.rvol, 3);
}

// 2. Live check: buildChartData on Daily & 4H
for (const tf of ["1d", "4h"]) {
  const c = await buildChartData("AAPL", tf);
  assert.ok(c && c.candles.length >= 60, `Expected >=60 candles for AAPL ${tf}`);
  assert.ok(c.rvol > 0 && c.vol > 0 && c.avgVol > 0, `Expected positive volume stats for ${tf}`);
  assert.ok(c.fourMonthIdx >= 0 && c.fourMonthIdx < c.candles.length, `Invalid fourMonthIdx for ${tf}`);
  for (let i = 1; i < c.candles.length; i++) {
    assert.ok(c.candles[i][0] > c.candles[i - 1][0], `Non-ascending timestamps on ${tf} at ${i}`);
  }
  const last = c.candles[c.candles.length - 1];
  assert.ok(typeof last[5] === "number" && typeof last[6] === "number", `Missing EMA 65/300 on ${tf}`);
  assert.ok(typeof last[7] === "number" && last[7] >= -100 && last[7] <= 100, `Invalid TMEO on ${tf}`);
  if (tf === "1d") {
    assert.ok(c.quarterStarts.length >= 2, "Expected quarterly dividers on Daily");
    assert.ok(typeof last[8] === "number", "Expected quarterly avg price on Daily");
  } else {
    assert.equal(c.quarterStarts.length, 0, "Expected no quarterly dividers on 4H");
  }
  console.log(`OK buildChartData AAPL ${tf}: ${c.candles.length} bars, 4M idx=${c.fourMonthIdx}, rvol=${c.rvol}x, tmeo=${last[7]}`);
}

// 3. API route validation checks
{
  const bad = await chartGET(new Request("http://localhost/api/chart?symbol=BAD!!&tf=1d"));
  assert.equal(bad.status, 400);
  const ok = await chartGET(new Request("http://localhost/api/chart?symbol=MSFT&tf=1d"));
  assert.equal(ok.status, 200);
  const j = await ok.json();
  assert.equal(j.symbol, "MSFT");

  const snapGet = await snapshotGET();
  assert.equal(snapGet.status, 200);
  const snapBad = await snapshotPOST(
    new Request("http://localhost/api/snapshot", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "prune", weekStart: "bad" }),
    })
  );
  // Without BLOB token locally, returns 200 {storage:false}; with token validates 400
  assert.ok(snapBad.status === 200 || snapBad.status === 400);

  const stGet = await starsGET();
  assert.equal(stGet.status, 200);
  const stPut = await starsPUT(
    new Request("http://localhost/api/stars", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ stars: [{ t: "aapl", n: "Apple", mc: 3500000, sec: "Tech", tf: "1d", rvol: 1.5 }, { t: "INVALID!!" }] }),
    })
  );
  assert.equal(stPut.status, 200);
  const stRes = await stPut.json();
  assert.equal(stRes.count, 1);
}

console.log("ALL SELF-CHECKS PASSED");
