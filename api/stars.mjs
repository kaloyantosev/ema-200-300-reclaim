import { get, put } from "@vercel/blob";

const STARS_PATH = "watchlist/stars.json";
const TICKER_RE = /^[A-Z]{1,5}(-[A-Z])?$/;
const MAX_STARS = 500;

function hasBlobConfig() {
  return Boolean(
    process.env.BLOB_READ_WRITE_TOKEN ||
      (process.env.VERCEL_OIDC_TOKEN && process.env.BLOB_STORE_ID)
  );
}

function sanitizeStars(input) {
  if (!Array.isArray(input)) return null;
  const seen = new Set();
  const out = [];
  for (const raw of input) {
    if (!raw || typeof raw !== "object") continue;
    const t = String(raw.t || "").trim().toUpperCase();
    if (!TICKER_RE.test(t) || seen.has(t)) continue;
    seen.add(t);
    const numOrNull = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
    out.push({
      t,
      n: String(raw.n || t).slice(0, 80),
      mc: numOrNull(raw.mc),
      sec: String(raw.sec || "Other").slice(0, 50),
      tf: raw.tf === "4h" ? "4h" : "1d",
      group: raw.group === "ema65" ? "ema65" : "both",
      dir: raw.dir === "D" ? "D" : "U",
      at: String(raw.at || "").slice(0, 20),
      p: numOrNull(raw.p),
      chg: numOrNull(raw.chg),
      tmeo: numOrNull(raw.tmeo),
      vol: numOrNull(raw.vol),
      avgVol: numOrNull(raw.avgVol),
      rvol: numOrNull(raw.rvol),
      starredAt: String(raw.starredAt || new Date().toISOString()).slice(0, 30),
    });
    if (out.length >= MAX_STARS) break;
  }
  return out;
}

export async function GET() {
  if (!hasBlobConfig()) {
    return Response.json(
      { storage: false, stars: [] },
      { headers: { "Cache-Control": "no-store" } }
    );
  }
  try {
    const res = await get(STARS_PATH, { access: "private", useCache: false });
    if (!res || res.statusCode !== 200 || !res.stream) {
      return Response.json(
        { storage: true, stars: [] },
        { headers: { "Cache-Control": "no-store" } }
      );
    }
    const parsed = await new Response(res.stream).json();
    const stars = sanitizeStars(parsed) || [];
    return Response.json(
      { storage: true, stars },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (err) {
    console.error("api/stars GET error:", err);
    return Response.json(
      { error: "Failed to read starred stocks" },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}

export async function PUT(request) {
  try {
    const body = await request.json();
    const clean = sanitizeStars(body?.stars);
    if (!clean) {
      return Response.json({ error: "stars must be an array" }, { status: 400 });
    }
    if (!hasBlobConfig()) {
      return Response.json(
        { ok: true, storage: false, count: clean.length },
        { headers: { "Cache-Control": "no-store" } }
      );
    }
    await put(STARS_PATH, JSON.stringify(clean), {
      access: "private",
      allowOverwrite: true,
      addRandomSuffix: false,
      contentType: "application/json",
    });
    return Response.json(
      { ok: true, storage: true, count: clean.length },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (err) {
    console.error("api/stars PUT error:", err);
    return Response.json(
      { error: "Failed to save starred stocks" },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}
