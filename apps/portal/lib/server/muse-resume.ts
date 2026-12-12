import "server-only";
import { db } from "./db.ts";
import { addJobEvent } from "./jobs.ts";
import { audit } from "./audit.ts";
import { decideLocalDone, type LocalDoneOutcome } from "../studio/muse-resume.ts";
import { supersededBy } from "../studio/muse-retry.ts";

/** Answers a worker's local-done report (studio/muse-resume.ts). Writes one timeline event per job and kind, never more. */
export async function recordLocalDone(jobId: string, workerId: string, input: { doneAt?: string; files?: number }): Promise<(LocalDoneOutcome & { status: string }) | null> {
  const [job] = await db()`SELECT status, worker_id, result FROM jobs WHERE id = ${jobId} AND type = 'agent-task'`;
  if (!job) return null;
  const out = decideLocalDone({ status: String(job.status), supersededBy: supersededBy(job.result), workerIsOwner: job.worker_id === workerId });
  if (out.kind === "stale") {
    const seen = await db()`SELECT 1 FROM job_events WHERE job_id = ${jobId} AND message LIKE 'Done on the Muse machine but never uploaded%' LIMIT 1`;
    if (seen.length === 0) await addJobEvent(jobId, "warn", out.message);
  }
  await audit({ workerId, action: "muse_bridge.local-done", target: jobId, detail: { outcome: out.kind, status: job.status, doneAt: input.doneAt ?? null, files: input.files ?? null } });
  return { ...out, status: String(job.status) };
}
