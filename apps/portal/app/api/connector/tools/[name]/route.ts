import { authenticateConnector, readConnectorBody, runConnectorTool } from "@/lib/server/muse-connector.ts";

/**
 * The REST twin of the MCP door (docs/muse-connector.md): POST /api/connector/tools/<name> with the tool's arguments as
 * a JSON object. The same worker key, the same function, the same answers as tools/call. JSON everywhere, no redirects.
 */
export const dynamic = "force-dynamic";
/** hermes_ask outside a task waits up to 60 s for Hermes (connector-readonly.ts waitSec), so the route may run longer than the default. */
export const maxDuration = 90;

const headers = { "cache-control": "no-store" };

export async function POST(request: Request, ctx: { params: Promise<{ name: string }> }) {
  const auth = await authenticateConnector(request);
  if (!auth.ok) return auth.response;
  const { name } = await ctx.params;
  const body = await readConnectorBody(request);
  if (!body.ok) return body.response;
  let args: unknown = {};
  if (body.text.trim()) {
    try {
      args = JSON.parse(body.text) as unknown;
    } catch {
      return Response.json({ ok: false, error: "The body is not valid JSON" }, { status: 400, headers });
    }
    if (typeof args !== "object" || args === null || Array.isArray(args)) return Response.json({ ok: false, error: "The body must be a JSON object of arguments" }, { status: 422, headers });
  }
  try {
    const out = await runConnectorTool(auth.worker, name, args);
    return Response.json(out.body, { status: out.status, headers });
  } catch (err) {
    console.error("connector tool failed", err instanceof Error ? err.message : String(err));
    return Response.json({ ok: false, error: "Internal error" }, { status: 500, headers });
  }
}

export async function GET() {
  return Response.json({ ok: false, error: "Use POST with a JSON object of arguments." }, { status: 405, headers: { Allow: "POST", ...headers } });
}
