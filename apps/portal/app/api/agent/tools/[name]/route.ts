import { agentToolbox, readCappedBody } from "@/lib/server/agent-tools.ts";
import { ToolError } from "@/lib/studio/agent-mcp.ts";

/**
 * One tool per POST, for an agent that does not speak MCP: the body is the tool's arguments as JSON, the answer is the
 * tool's result as JSON. It calls the same tool functions as /api/mcp. Status codes: 401 no usable key, 403 the key's
 * tier is too low, 404 unknown tool, run, Muse task or thread, 409 idempotency key or request_id reused for a different
 * request, a run in the wrong state or a Muse task with an attempt running, 413 body too large, 422 bad arguments or a
 * context reference the key may not see, 503 Muse cannot produce or take a task right now. Stills come back as download
 * paths, not image data.
 */
export const dynamic = "force-dynamic";

export async function POST(request: Request, ctx: { params: Promise<{ name: string }> }) {
  const auth = await agentToolbox(request, false);
  if (!auth.ok) return auth.response;
  const body = await readCappedBody(request);
  if (!body.ok) return body.response;
  let args: unknown = {};
  if (body.text.trim()) {
    try {
      args = JSON.parse(body.text);
    } catch {
      return Response.json({ error: "The body must be a JSON object of arguments" }, { status: 400 });
    }
  }
  const { name } = await ctx.params;
  try {
    const out = await auth.box.call(name, args);
    return Response.json(out.value);
  } catch (err) {
    if (err instanceof ToolError) return Response.json({ error: err.message, ...(err.details ? { details: err.details } : {}) }, { status: err.status });
    console.error("agent tool failed", name, err);
    return Response.json({ error: "The tool failed" }, { status: 500 });
  }
}

export async function GET() {
  return Response.json({ error: "Use POST with the arguments as JSON. GET /api/agent/tools lists the tools." }, { status: 405, headers: { Allow: "POST" } });
}
