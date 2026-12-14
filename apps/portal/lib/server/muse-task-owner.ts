import "server-only";
import { db } from "./db.ts";
import { ownerSyncTask } from "./muse-facade.ts";
import { parseTaskCode, TERMINAL_STATES, taskView, type FacadeState } from "../studio/muse-facade.ts";
import { createdByLabel, shapeTaskList, type TaskFilter, type TaskListInput } from "../studio/muse-tasks-view.ts";

/**
 * The owner's reads of Muse tasks, for the portal's Tasks pages (creating, replying and cancelling are in
 * server/muse-facade.ts so they share the agent tools' code path). The owner sees every task: those the owner made and
 * those an agent key made. A read brings each open task's status up to date first (syncTask), like the agent tools do.
 * Nothing here writes besides what syncTask writes.
 */

const MAX_LIST = 200;
/** Open tasks synced per page load, newest first. Older open rows show their stored status; their own page syncs them. */
const MAX_SYNC = 20;
const MAX_EVENTS = 300;
const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : typeof v === "string" ? v : null);

/** Tasks for the list page, newest first, under a filter. Open tasks are synced so the status is current. */
export async function ownerListTasks(filter: TaskFilter, now: Date = new Date()) {
  const sql = db();
  const rows = await sql`
    SELECT t.*, u.name AS user_name, k.name AS key_name, r.code AS run_code,
      (SELECT max(e.created_at) FROM job_events e WHERE e.job_id = t.current_job_id) AS last_progress_at
    FROM muse_tasks t
    LEFT JOIN users u ON u.id = t.created_by_user
    LEFT JOIN agent_keys k ON k.id = t.agent_key_id
    LEFT JOIN pipeline_runs r ON r.id = t.run_id
    ORDER BY t.created_at DESC LIMIT ${MAX_LIST}
  `;
  const inputs: TaskListInput[] = [];
  let synced = 0;
  for (const r of rows) {
    let status = String(r.status) as FacadeState;
    let message = "";
    let attempt = Number(r.attempt ?? 1);
    let hasResult = r.result !== null && r.result !== undefined;
    let updatedAt: unknown = r.updated_at;
    if (!TERMINAL_STATES.has(status) && synced < MAX_SYNC) {
      synced++;
      const s = await ownerSyncTask(String(r.id));
      status = s.view.status;
      message = s.view.message;
      attempt = s.task.attempt;
      hasResult = s.task.result !== null;
      updatedAt = s.task.updatedAt;
    }
    inputs.push({
      code: String(r.code),
      type: String(r.type),
      objective: String(r.objective ?? ""),
      status,
      message,
      attempt,
      runCode: (r.run_code as string | null) ?? null,
      createdAt: iso(r.created_at) ?? "",
      updatedAt: iso(updatedAt) ?? "",
      userName: (r.user_name as string | null) ?? null,
      keyName: (r.key_name as string | null) ?? null,
      lastProgressAt: iso(r.last_progress_at),
      hasResult,
    });
  }
  return shapeTaskList(inputs, filter, now);
}

/** Everything the task page shows, or null when there is no such task. */
export async function ownerTaskDetail(codeOrId: string) {
  const sql = db();
  const code = parseTaskCode(codeOrId) ?? codeOrId;
  const [found] = await sql`SELECT id FROM muse_tasks WHERE code = ${code}`;
  if (!found) return null;
  const { task, view } = await ownerSyncTask(String(found.id));

  const [who] = await sql`
    SELECT u.name AS user_name, k.name AS key_name FROM muse_tasks t
    LEFT JOIN users u ON u.id = t.created_by_user LEFT JOIN agent_keys k ON k.id = t.agent_key_id WHERE t.id = ${task.id}
  `;
  const [thread] = await sql`SELECT summary, decisions, open_questions, refs FROM muse_threads WHERE id = ${task.threadId}`;
  const [run] = task.runId ? await sql`SELECT id, code, topic, state FROM pipeline_runs WHERE id = ${task.runId}` : [];
  const jobs = await sql`
    SELECT id, status, error, created_at, started_at, finished_at FROM jobs
    WHERE type = 'agent-task' AND payload->>'facadeTaskId' = ${task.id} ORDER BY created_at
  `;
  const jobIds = jobs.map((j) => String(j.id));
  const events = await sql`SELECT id, kind, job_id, detail, created_at FROM muse_task_events WHERE task_id = ${task.id} ORDER BY id LIMIT ${MAX_EVENTS}`;
  const asks = await sql`
    SELECT ticket, job_id, question, status, answer, error, created_at, answered_at, continued_at FROM hermes_asks
    WHERE facade_task_id = ${task.id} OR job_id = ANY(${jobIds}::uuid[]) ORDER BY created_at
  `;
  const skillCalls = await sql`
    SELECT tool, skill_id, skill_version, sha256, source, created_at FROM hermes_skill_calls WHERE job_id = ANY(${jobIds}::uuid[]) ORDER BY id
  `;
  const workspaces = await sql`
    SELECT artifact_id, job_id, stage, attempt, files, bytes, sha256, created_at FROM run_workspaces WHERE facade_task_id = ${task.id} ORDER BY created_at
  `;
  const artifacts = await sql`
    SELECT id, job_id, name, content_type, bytes FROM artifacts WHERE job_id = ANY(${jobIds}::uuid[]) ORDER BY created_at
  `;
  const [prog] = task.currentJobId ? await sql`SELECT max(created_at) AS at FROM job_events WHERE job_id = ${task.currentJobId}` : [];
  const result = task.result && typeof task.result === "object" ? (task.result as Record<string, unknown>) : null;

  return {
    task: taskView(task, view),
    createdBy: createdByLabel({ userName: (who?.user_name as string | null) ?? null, keyName: (who?.key_name as string | null) ?? null }),
    lastProgressAt: iso(prog?.at) ?? iso(task.updatedAt),
    ownedByPortal: task.createdByUser !== null,
    request: task.request,
    run: run ? { id: String(run.id), code: (run.code as string | null) ?? null, topic: String(run.topic ?? ""), state: String(run.state ?? "") } : null,
    thread: {
      summary: String(thread?.summary ?? ""),
      decisions: thread?.decisions ?? [],
      openQuestions: thread?.open_questions ?? [],
      refs: thread?.refs ?? [],
    },
    attempts: jobs.map((j) => ({ jobId: String(j.id), status: String(j.status), error: (j.error as string | null) ?? null, createdAt: iso(j.created_at), finishedAt: iso(j.finished_at) })),
    events: events.map((e) => ({ id: Number(e.id), kind: String(e.kind), jobId: (e.job_id as string | null) ?? null, detail: e.detail ?? {}, at: iso(e.created_at) })),
    hermesAsks: asks.map((a) => ({
      ticket: String(a.ticket),
      jobId: String(a.job_id),
      question: String(a.question),
      status: String(a.status),
      answer: (a.answer as string | null) ?? null,
      error: (a.error as string | null) ?? null,
      askedAt: iso(a.created_at),
      answeredAt: iso(a.answered_at),
      continuedAt: iso(a.continued_at),
    })),
    skillsUsed: result && Array.isArray(result.skills_used) ? result.skills_used : [],
    skillCalls: skillCalls.map((c) => ({ tool: String(c.tool), skillId: (c.skill_id as string | null) ?? null, version: (c.skill_version as string | null) ?? null, source: (c.source as string | null) ?? null, at: iso(c.created_at) })),
    workspaces: workspaces.map((w) => ({ artifactId: String(w.artifact_id), jobId: String(w.job_id), stage: String(w.stage), attempt: Number(w.attempt), files: Number(w.files), bytes: Number(w.bytes), at: iso(w.created_at) })),
    artifacts: artifacts.map((a) => ({ id: String(a.id), jobId: String(a.job_id), name: String(a.name), contentType: String(a.content_type), bytes: Number(a.bytes) })),
  };
}

export type OwnerTaskDetail = NonNullable<Awaited<ReturnType<typeof ownerTaskDetail>>>;


/** The Muse tasks that name a run, newest first, for the run page. Status is as stored (the task page syncs it). */
export async function ownerTasksOfRun(runId: string) {
  if (!/^[0-9a-f-]{36}$/i.test(runId)) return [];
  const rows = await db()`SELECT code, objective, status, created_at FROM muse_tasks WHERE run_id = ${runId} ORDER BY created_at DESC LIMIT 20`;
  return rows.map((r) => ({ code: String(r.code), objective: String(r.objective ?? ""), status: String(r.status), createdAt: iso(r.created_at) ?? "" }));
}
