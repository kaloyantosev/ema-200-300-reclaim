import { isCommonStock, scanBatch } from "../lib/ema_tmeo.mjs";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TICKER_RE = /^[A-Z]{1,5}(-[A-Z])?$/;
const MAX_BATCH = 60;

export async function POST(request) {
  try {
    const body = await request.json();
    const { stocks, latestClosedDate, weekStart } = body || {};
    if (
      !Array.isArray(stocks) ||
      stocks.length === 0 ||
      stocks.length > MAX_BATCH ||
      !DATE_RE.test(String(latestClosedDate || "")) ||
      !DATE_RE.test(String(weekStart || ""))
    ) {
      return Response.json({ error: "Invalid batch parameters" }, { status: 400 });
    }

    const clean = [];
    for (const s of stocks) {
      if (!Array.isArray(s) || s.length < 4) continue;
      const t = String(s[0] || "").trim().toUpperCase();
      const nm = String(s[1] || t).slice(0, 60);
      if (!TICKER_RE.test(t) || !isCommonStock(t, nm)) continue;
      clean.push([
        t,
        nm,
        Number(s[2]) || 0,
        String(s[3] || "Other").slice(0, 40),
      ]);
    }
    if (clean.length === 0) {
      return Response.json({ error: "No valid tickers in batch" }, { status: 400 });
    }

    const res = await scanBatch(clean, latestClosedDate, weekStart, 10);
    return Response.json(res, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (err) {
    console.error("api/scan-batch error:", err);
    return Response.json({ error: "Batch scan failed" }, { status: 500 });
  }
}
