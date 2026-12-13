import { authenticateAgent } from "@/lib/server/agent-keys.ts";
import { stillForAgent, unauthenticatedResponse } from "@/lib/server/agent-tools.ts";
import { facadeArtifactForAgent, runFileForAgent } from "@/lib/server/muse-facade.ts";
import { serveStored } from "@/lib/server/serve.ts";
import { isUuid } from "@/lib/server/worker-api.ts";

/**
 * A file for an agent key (Bearer). The REST run_result lists stills by these paths, and a Muse task's result lists its
 * files the same way. Served: an image that is a preview still of a run this key may see (its own runs, all for staff),
 * a file of a Muse task's job when the key owns the task (staff: any), or a run's workspace, page bundle or rendered
 * video that run_result lists, for a run the key may see (run workspace, worker 0.25.0). Every other case is the same
 * 404, so a key learns nothing about files it may not see. No key, or a bad one, is the same 401 as the other agent routes.
 */
export const dynamic = "force-dynamic";

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const auth = await authenticateAgent(req.headers.get("authorization"));
  if (!auth.ok) return unauthenticatedResponse();
  const { id } = await ctx.params;
  const notFound = () => Response.json({ error: "Not found" }, { status: 404 });
  if (!isUuid(id)) return notFound();
  const who = { tier: auth.tier, keyId: auth.keyId };
  const file = (await stillForAgent(id, who)) ?? (await facadeArtifactForAgent(id, who)) ?? (await runFileForAgent(id, who));
  if (!file) return notFound();
  // Stills are images and stay inline; anything else a Muse task left (a page, notes) is a download, never rendered here.
  return serveStored(req, file, !file.content_type.toLowerCase().startsWith("image/"));
}
