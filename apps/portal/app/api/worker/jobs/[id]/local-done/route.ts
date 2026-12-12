import { z } from "zod";
import { recordLocalDone } from "@/lib/server/muse-resume.ts";
import { isUuid, jsonError, parseJson, withWorker } from "@/lib/server/worker-api.ts";

/**
 * Worker 0.22.0+: "this task's out/DONE is on my disk and the portal never acknowledged the result" (docs/muse-bridge.md,
 * "Results and the ack"). The portal writes it on the task's timeline and says where the job stands. It accepts nothing
 * from the folder: a job that is not running on this worker cannot be completed late.
 */
const schema = z.object({ doneAt: z.string().max(40).optional(), files: z.number().int().min(0).max(1000).optional() });

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  return withWorker(req, async (worker) => {
    if (!isUuid(id)) return jsonError(404, "Unknown job");
    const input = await parseJson(req, schema);
    if (input instanceof Response) return input;
    const out = await recordLocalDone(id, worker.id, input);
    if (!out) return jsonError(404, "Unknown job");
    return Response.json(out);
  });
}
