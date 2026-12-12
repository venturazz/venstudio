import "server-only";
import { db } from "./db.ts";
import type { NowMuse } from "../studio/run-now.ts";

/**
 * The Muse task a run is waiting on right now, with its newest job events, for the "now" panel on the run page
 * (studio/run-now.ts says what is shown). Reads Postgres only. A retried task is a new job (clone-on-retry), so the
 * newest queued or running agent-task of the run is the one that matters. A Muse facade task that only reads the run
 * (a review an agent asked for) is not what the run waits on and is left out. Null when none, or when the id is not a uuid.
 */
export async function museTaskOfRun(runId: string): Promise<NowMuse | null> {
  if (!/^[0-9a-f-]{36}$/i.test(runId)) return null;
  const sql = db();
  const [job] = await sql`
    SELECT j.id, j.status, j.message, w.name AS worker_name
    FROM jobs j LEFT JOIN workers w ON w.id = j.worker_id
    WHERE j.type = 'agent-task' AND j.payload->>'runId' = ${runId} AND j.status IN ('queued', 'running')
      AND COALESCE(j.payload->>'museStage', '') <> 'facade'
    ORDER BY j.created_at DESC
    LIMIT 1
  `;
  if (!job) return null;
  const rows = await sql`
    SELECT level, message, created_at FROM (
      SELECT id, level, message, created_at FROM job_events WHERE job_id = ${job.id as string} ORDER BY id DESC LIMIT 30
    ) t ORDER BY id
  `;
  return {
    status: job.status === "running" ? "running" : "queued",
    workerName: typeof job.worker_name === "string" ? job.worker_name : null,
    message: typeof job.message === "string" ? job.message : "",
    events: rows.map((r) => ({ level: String(r.level), message: String(r.message), at: r.created_at as Date })),
  };
}
