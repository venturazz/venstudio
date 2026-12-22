import "server-only";
import { db } from "./db.ts";
import { buildReadOnlyContextPack, type PackJob } from "../studio/connector-readonly.ts";

/**
 * The context pack of a read-only ask (database side; the format and its tests are in studio/connector-readonly.ts).
 *
 * Every query here is scoped by job ids that come from THIS worker's own jobs (jobs.worker_id = the key's worker), never
 * from the question, and the run stage history counts only jobs this worker ran. So Hermes receives nothing about another
 * worker, whatever the question says. That is the real protection of a read-only ask; the question classifier is only a
 * filter in front of it.
 */

/** At most this many jobs go into one pack; the focus job first, then the newest. */
const PACK_JOBS = 4;

export async function gatherContextPack(w: { workerId: string; name: string }, ownJobIds: readonly string[], focusJobId: string | null): Promise<string> {
  const sql = db();
  const ids = [...(focusJobId ? [focusJobId] : []), ...ownJobIds.filter((x) => x !== focusJobId)].slice(0, PACK_JOBS);
  const jobs: PackJob[] = [];
  for (const id of ids) {
    const [j] = await sql`
      SELECT j.id, j.status, j.error, j.progress, j.message, j.started_at, j.finished_at, j.payload->>'stage' AS stage, j.payload->>'museStage' AS muse_stage,
             j.payload->>'runId' AS run_id, mt.code AS task_code, mt.objective, pr.code AS run_code, pr.topic, pr.state AS run_state
      FROM jobs j
      LEFT JOIN muse_tasks mt ON mt.current_job_id = j.id
      LEFT JOIN pipeline_runs pr ON pr.id::text = j.payload->>'runId'
      WHERE j.id = ${id} AND j.worker_id = ${w.workerId} AND j.type = 'agent-task'
    `;
    if (!j) continue;
    const events = await sql`SELECT level, message, created_at FROM (SELECT id, level, message, created_at FROM job_events WHERE job_id = ${id} ORDER BY id DESC LIMIT 14) t ORDER BY id`;
    const skills = await sql`SELECT DISTINCT skill_id, skill_version, tool FROM hermes_skill_calls WHERE job_id = ${id} AND tool = 'hermes-get-skill' AND skill_id IS NOT NULL LIMIT 8`;
    const artifacts = await sql`SELECT name, bytes, content_type FROM artifacts WHERE job_id = ${id} ORDER BY created_at DESC LIMIT 8`;
    const workspaces = await sql`SELECT stage, files, bytes, created_at FROM run_workspaces WHERE job_id = ${id} ORDER BY created_at DESC LIMIT 3`;
    const history = typeof j.run_id === "string"
      ? await sql`SELECT payload->>'stage' AS stage, status, finished_at FROM jobs WHERE worker_id = ${w.workerId} AND type = 'agent-task' AND payload->>'runId' = ${j.run_id} ORDER BY created_at LIMIT 12`
      : [];
    const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
    jobs.push({
      id,
      taskCode: str(j.task_code),
      runCode: str(j.run_code),
      runTopic: str(j.topic),
      runState: str(j.run_state),
      status: String(j.status),
      stage: str(j.stage),
      museStage: str(j.muse_stage),
      objective: str(j.objective),
      error: str(j.error),
      progress: j.progress === null || j.progress === undefined ? null : Number(j.progress),
      message: str(j.message),
      startedAt: (j.started_at as Date | null) ?? null,
      finishedAt: (j.finished_at as Date | null) ?? null,
      events: events.map((e) => ({ level: String(e.level), message: String(e.message), at: e.created_at as Date })),
      skills: skills.map((s) => ({ id: String(s.skill_id), version: str(s.skill_version), tool: String(s.tool) })),
      artifacts: artifacts.map((a) => ({ name: String(a.name), bytes: Number(a.bytes), contentType: String(a.content_type) })),
      workspaces: workspaces.map((x) => ({ stage: str(x.stage), files: x.files === null ? null : Number(x.files), bytes: x.bytes === null ? null : Number(x.bytes), createdAt: x.created_at as Date })),
      stageHistory: history.map((h) => ({ stage: str(h.stage), status: String(h.status), finishedAt: (h.finished_at as Date | null) ?? null })),
    });
  }
  return buildReadOnlyContextPack({ workerName: w.name, jobs, focusJobId });
}
