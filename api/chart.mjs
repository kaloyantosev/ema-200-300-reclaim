import { buildChartData, resolveClosedSession } from "../lib/ema_tmeo.mjs";

const TICKER_RE = /^[A-Z]{1,5}(-[A-Z])?$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export async function GET(request) {
  try {
    const url = new URL(request.url);
    const symbol = String(url.searchParams.get("symbol") || "").trim().toUpperCase();
    const tf = String(url.searchParams.get("tf") || "1d").trim().toLowerCase();
    let latestClosedDate = String(url.searchParams.get("latestClosedDate") || "").trim();
    let weekStart = String(url.searchParams.get("weekStart") || "").trim();
    const rawGroup = String(url.searchParams.get("group") || "").trim().toLowerCase();
    const rawDir = String(url.searchParams.get("dir") || "").trim().toUpperCase();
    const prefKind = rawGroup === "both" || rawGroup === "ema65" ? rawGroup : null;
    const prefDir = rawDir === "U" || rawDir === "D" ? rawDir : null;

    if (!TICKER_RE.test(symbol) || (tf !== "1d" && tf !== "4h")) {
      return Response.json({ error: "Invalid symbol or timeframe" }, { status: 400 });
    }
    if (latestClosedDate && !DATE_RE.test(latestClosedDate)) {
      return Response.json({ error: "Invalid latestClosedDate" }, { status: 400 });
    }
    if (weekStart && !DATE_RE.test(weekStart)) {
      return Response.json({ error: "Invalid weekStart" }, { status: 400 });
    }

    if (!latestClosedDate) {
      const sess = await resolveClosedSession();
      latestClosedDate = sess.latestClosedDate;
      if (!weekStart) weekStart = sess.weekStart;
    }

    const chart = await buildChartData(symbol, tf, latestClosedDate, weekStart || null, prefKind, prefDir);
    if (!chart) {
      return Response.json({ error: "Insufficient chart data" }, { status: 404 });
    }

    return Response.json(chart, {
      headers: {
        // Keyed by query params including latestClosedDate; refreshes cleanly on new close
        "Cache-Control": "public, s-maxage=21600, stale-while-revalidate=3600",
      },
    });
  } catch (err) {
    console.error("api/chart error:", err);
    return Response.json({ error: "Failed to load chart data" }, { status: 500 });
  }
}
