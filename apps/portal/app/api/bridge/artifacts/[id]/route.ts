import { authenticateBridge, bridgeArtifactFile } from "@/lib/server/muse-bridge.ts";
import { serveStored } from "@/lib/server/serve.ts";
import { isUuid, jsonError } from "@/lib/server/worker-api.ts";

/**
 * One artifact of the run a task belongs to, for the task's bridge token (docs/muse-bridge.md). Another run's file, or
 * one that does not exist, is the same 404. Files over the bridge's size cap are 413.
 */
export const dynamic = "force-dynamic";

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const auth = await authenticateBridge(req);
    if (!auth.ok) return auth.response;
    const { id } = await ctx.params;
    if (!isUuid(id)) return jsonError(404, "No such artifact in this task's run");
    const found = await bridgeArtifactFile(auth.job, id);
    if (!found.ok) return jsonError(found.status, found.error);
    return serveStored(req, found.file, true);
  } catch (err) {
    console.error("bridge artifact failed", err);
    return jsonError(500, "Internal error");
  }
}
