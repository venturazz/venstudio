import { agentToolbox, readCappedBody } from "@/lib/server/agent-tools.ts";
import { handleMcp, parseMcpBody } from "@/lib/studio/agent-mcp.ts";

/**
 * The MCP door for an outside agent (Hermes): JSON-RPC 2.0 over one POST, stateless, JSON responses (docs/agent-mcp.md).
 * Guarded by an agent key (Authorization: Bearer vsk_...), never by a browser session, so it works from a server.
 * No usable key is 401 (one body for every case): the route fails closed like the schedule tick. The tools and their rules live in
 * lib/studio/agent-mcp.ts; this file only reads the request and writes the answer.
 */
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const auth = await agentToolbox(request, true);
  if (!auth.ok) return auth.response;
  const body = await readCappedBody(request);
  if (!body.ok) return body.response;
  const parsed = parseMcpBody(body.text);
  if (!parsed.ok) return Response.json(parsed.body, { status: parsed.status });
  try {
    const out = await handleMcp(parsed.payload, auth.box);
    // A notification gets 202 and no body.
    return out.body === null ? new Response(null, { status: 202 }) : Response.json(out.body, { status: out.status });
  } catch (err) {
    console.error("mcp failed", err);
    return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32603, message: "Internal error" } }, { status: 500 });
  }
}

/** This server does not stream, so there is nothing to GET. */
export async function GET() {
  return Response.json({ error: "Use POST with a JSON-RPC 2.0 body." }, { status: 405, headers: { Allow: "POST" } });
}
