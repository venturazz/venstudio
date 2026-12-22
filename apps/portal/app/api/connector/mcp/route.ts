import { authenticateConnector, readConnectorBody, runConnectorTool } from "@/lib/server/muse-connector.ts";
import { handleConnectorMcp, parseConnectorBody } from "@/lib/studio/muse-connector.ts";

/**
 * The MCP door of the native Muse connector (docs/muse-connector.md): JSON-RPC 2.0 over one POST, stateless, JSON
 * answers. Guarded by a worker's connector key (Authorization: Bearer vsw_...), never a session. No usable key is the
 * same 401 body for every case. It never redirects: Muse drops credentials on a redirect.
 */
export const dynamic = "force-dynamic";
/** hermes_ask outside a task waits up to 60 s for Hermes (connector-readonly.ts waitSec), so the route may run longer than the default. */
export const maxDuration = 90;

const headers = { "cache-control": "no-store" };

export async function POST(request: Request) {
  const auth = await authenticateConnector(request);
  if (!auth.ok) return auth.response;
  const body = await readConnectorBody(request);
  if (!body.ok) return body.response;
  const parsed = parseConnectorBody(body.text);
  if (!parsed.ok) return Response.json(parsed.body, { status: parsed.status, headers });
  try {
    const out = await handleConnectorMcp(parsed.payload, (name, args) => runConnectorTool(auth.worker, name, args));
    return out.body === null ? new Response(null, { status: 202, headers }) : Response.json(out.body, { status: out.status, headers });
  } catch (err) {
    console.error("connector mcp failed", err instanceof Error ? err.message : String(err));
    return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32603, message: "Internal error" } }, { status: 500, headers });
  }
}

/** This server does not stream, so there is nothing to GET. */
export async function GET() {
  return Response.json({ ok: false, error: "Use POST with a JSON-RPC 2.0 body." }, { status: 405, headers: { Allow: "POST", ...headers } });
}
