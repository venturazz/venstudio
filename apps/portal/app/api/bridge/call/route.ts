import { z } from "zod";
import { authenticateBridge, runBridgeTool } from "@/lib/server/muse-bridge.ts";
import { jsonError, parseJson } from "@/lib/server/worker-api.ts";

/**
 * The Muse studio bridge (docs/muse-bridge.md): one POST {tool, args} from `tools/venstudio` in a task folder. Guarded
 * by the task's own bridge token (Bearer vsb_...), never by the worker token, an agent key or a browser session. The
 * token names the job; the job's payload names the run; nothing the caller sends can widen that.
 */
export const dynamic = "force-dynamic";

const schema = z.object({ tool: z.string().max(40), args: z.unknown().optional() });

export async function POST(req: Request) {
  try {
    const auth = await authenticateBridge(req);
    if (!auth.ok) return auth.response;
    const input = await parseJson(req, schema);
    if (input instanceof Response) return input;
    const out = await runBridgeTool(auth.job, input.tool, input.args);
    return Response.json(out.body, { status: out.status, headers: { "cache-control": "no-store" } });
  } catch (err) {
    console.error("bridge call failed", err);
    return jsonError(500, "Internal error");
  }
}
