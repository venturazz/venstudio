import { agentToolbox } from "@/lib/server/agent-tools.ts";

/** The tools this key may call, with their JSON schemas (REST twin of MCP tools/list). Agent key required. */
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const auth = await agentToolbox(request, false);
  if (!auth.ok) return auth.response;
  return Response.json({ tools: auth.box.list() });
}
