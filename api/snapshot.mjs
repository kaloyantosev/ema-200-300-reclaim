import { del, get, list, put } from "@vercel/blob";

const SNAPSHOT_PREFIX = "snapshots/";
const SNAPSHOT_RE = /^snapshots\/(\d{4}-\d{2}-\d{2})\.json$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_PAYLOAD_BYTES = 4 * 1024 * 1024;

function hasBlobConfig() {
  return Boolean(
    process.env.BLOB_READ_WRITE_TOKEN ||
      (process.env.VERCEL_OIDC_TOKEN && process.env.BLOB_STORE_ID)
  );
}

async function listAllSnapshots() {
  const all = [];
  let cursor;
  do {
    const res = await list({ prefix: SNAPSHOT_PREFIX, cursor, limit: 500 });
    all.push(...res.blobs);
    cursor = res.hasMore ? res.cursor : undefined;
  } while (cursor);
  return all;
}

/** Delete every stored snapshot from weeks strictly before keepWeekStart (current Monday). */
async function pruneOlderSnapshots(keepWeekStart) {
  const blobs = await listAllSnapshots();
  const staleUrls = [];
  const deletedPaths = [];
  for (const b of blobs) {
    const m = b.pathname.match(SNAPSHOT_RE);
    if (!m || m[1] < keepWeekStart) {
      staleUrls.push(b.url);
      deletedPaths.push(b.pathname);
    }
  }
  if (staleUrls.length > 0) {
    await del(staleUrls);
  }
  return { deletedCount: staleUrls.length, deletedPaths };
}

export async function GET() {
  if (!hasBlobConfig()) {
    return Response.json(
      { storage: false, snapshot: null },
      { headers: { "Cache-Control": "no-store" } }
    );
  }
  try {
    const blobs = await listAllSnapshots();
    const dated = blobs
      .map((b) => ({ blob: b, m: b.pathname.match(SNAPSHOT_RE) }))
      .filter((x) => x.m)
      .sort((a, b) => b.m[1].localeCompare(a.m[1]));

    if (!dated.length) {
      return Response.json(
        { storage: true, snapshot: null },
        { headers: { "Cache-Control": "no-store" } }
      );
    }

    const latest = dated[0].blob;
    const res = await get(latest.pathname, { access: "private", useCache: false });
    if (!res || res.statusCode !== 200 || !res.stream) {
      return Response.json(
        { storage: true, snapshot: null },
        { headers: { "Cache-Control": "no-store" } }
      );
    }
    const snapshot = await new Response(res.stream).json();
    return Response.json(
      { storage: true, pathname: latest.pathname, snapshot },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (err) {
    console.error("api/snapshot GET error:", err);
    return Response.json(
      { error: "Failed to read snapshot from storage" },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}

export async function POST(request) {
  if (!hasBlobConfig()) {
    return Response.json(
      { ok: true, storage: false, deletedCount: 0 },
      { headers: { "Cache-Control": "no-store" } }
    );
  }
  try {
    const body = await request.json();
    const action = body?.action;

    if (action === "prune") {
      const weekStart = String(body?.weekStart || "").trim();
      if (!DATE_RE.test(weekStart)) {
        return Response.json({ error: "Invalid weekStart" }, { status: 400 });
      }
      const pruned = await pruneOlderSnapshots(weekStart);
      return Response.json(
        { ok: true, storage: true, ...pruned },
        { headers: { "Cache-Control": "no-store" } }
      );
    }

    if (action === "save") {
      const snapshot = body?.snapshot;
      if (
        !snapshot ||
        typeof snapshot !== "object" ||
        !DATE_RE.test(String(snapshot.weekStart || "")) ||
        !DATE_RE.test(String(snapshot.latestClosedDate || "")) ||
        !snapshot.boxes
      ) {
        return Response.json({ error: "Invalid snapshot payload" }, { status: 400 });
      }
      const serialized = JSON.stringify(snapshot);
      if (Buffer.byteLength(serialized, "utf8") > MAX_PAYLOAD_BYTES) {
        return Response.json({ error: "Snapshot too large" }, { status: 413 });
      }

      const pruned = await pruneOlderSnapshots(snapshot.weekStart);
      const pathname = `${SNAPSHOT_PREFIX}${snapshot.weekStart}.json`;
      await put(pathname, serialized, {
        access: "private",
        allowOverwrite: true,
        addRandomSuffix: false,
        contentType: "application/json",
      });

      return Response.json(
        { ok: true, storage: true, pathname, ...pruned },
        { headers: { "Cache-Control": "no-store" } }
      );
    }

    return Response.json({ error: "Unknown action" }, { status: 400 });
  } catch (err) {
    console.error("api/snapshot POST error:", err);
    return Response.json(
      { error: "Failed to update snapshot storage" },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}
