import { authenticateConnector, connectorMe } from "@/lib/server/muse-connector.ts";

/**
 * GET /api/connector/me: the test endpoint of the Muse connector. Muse does not check a key when it is saved, so the
 * first call is the proof: this returns the worker the key belongs to, its readiness and the tasks it runs now.
 */
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const auth = await authenticateConnector(request);
  if (!auth.ok) return auth.response;
  try {
    return Response.json(await connectorMe(auth.worker), { headers: { "cache-control": "no-store" } });
  } catch (err) {
    console.error("connector me failed", err instanceof Error ? err.message : String(err));
    return Response.json({ ok: false, error: "Internal error" }, { status: 500, headers: { "cache-control": "no-store" } });
  }
}
