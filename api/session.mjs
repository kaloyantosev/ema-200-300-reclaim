import { resolveClosedSession } from "../lib/ema_tmeo.mjs";

export async function GET() {
  try {
    const session = await resolveClosedSession();
    return Response.json(session, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (err) {
    console.error("api/session error:", err);
    return Response.json(
      { error: "Failed to resolve closed US session" },
      { status: 502 }
    );
  }
}
