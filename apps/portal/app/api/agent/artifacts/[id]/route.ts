import { authenticateAgent } from "@/lib/server/agent-keys.ts";
import { stillForAgent, unauthenticatedResponse } from "@/lib/server/agent-tools.ts";
import { serveStored } from "@/lib/server/serve.ts";
import { isUuid } from "@/lib/server/worker-api.ts";

/**
 * A still of a run, for an agent key (Bearer). The REST run_result lists these paths. Only an image that is a preview
 * still of a run this key may see (its own runs, all for staff) is served; every other case is the same 404, so a key
 * learns nothing about files it may not see. No key, or a bad one, is the same 401 as the other agent routes.
 */
export const dynamic = "force-dynamic";

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const auth = await authenticateAgent(req.headers.get("authorization"));
  if (!auth.ok) return unauthenticatedResponse();
  const { id } = await ctx.params;
  const notFound = () => Response.json({ error: "Not found" }, { status: 404 });
  if (!isUuid(id)) return notFound();
  const file = await stillForAgent(id, { tier: auth.tier, keyId: auth.keyId });
  if (!file) return notFound();
  return serveStored(req, file, false);
}
