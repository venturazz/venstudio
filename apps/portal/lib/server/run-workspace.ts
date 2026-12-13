import "server-only";
import { db } from "./db.ts";
import { parseWorkspaceManifest, workspaceAttemptOf, WORKSPACE_ARTIFACT, type StoredWorkspace } from "../studio/run-workspace.ts";

/**
 * Run workspace, database side (the rules are in studio/run-workspace.ts, the picture in docs/muse-bridge.md).
 *
 * When a 0.25.0 worker finishes an agent task that was asked to keep its workspace, it has uploaded
 * agent-workspace.json. recordWorkspace notes that artifact in run_workspaces, keyed by the job's run and facade task,
 * so the next revision of the same run or task can name it (latestRunWorkspace, latestTaskWorkspace). Only the file
 * list is copied; the file stays an artifact of its job.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const asRecord = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const uuidOrNull = (v: unknown): string | null => (typeof v === "string" && UUID_RE.test(v) ? v.toLowerCase() : null);

export interface RunWorkspace extends StoredWorkspace {
  files: number;
  bytes: number;
  createdAt: Date;
}

function toWorkspace(r: Record<string, unknown>): RunWorkspace {
  return {
    artifactId: String(r.artifact_id),
    sha256: String(r.sha256),
    attempt: Number(r.attempt),
    jobId: String(r.job_id),
    files: Number(r.files),
    bytes: Number(r.bytes),
    createdAt: r.created_at as Date,
  };
}

/**
 * Records the workspace a finished agent-task job uploaded. Does nothing for another job type, a job without
 * agent-workspace.json or a valid manifest in its result, or a job with neither a run nor a facade task. Idempotent
 * (one row per artifact). Returns whether a row now exists for this job.
 */
export async function recordWorkspace(jobId: string): Promise<boolean> {
  if (!UUID_RE.test(jobId)) return false;
  const sql = db();
  const [job] = await sql`SELECT id, type, payload, result FROM jobs WHERE id = ${jobId}`;
  if (!job || job.type !== "agent-task") return false;
  const manifest = parseWorkspaceManifest(job.result);
  if (!manifest) return false;
  const [art] = await sql`SELECT id, sha256, bytes FROM artifacts WHERE job_id = ${jobId} AND name = ${WORKSPACE_ARTIFACT} LIMIT 1`;
  if (!art) return false;
  const payload = asRecord(job.payload);
  const runRef = uuidOrNull(payload.runId);
  const [run] = runRef ? await sql`SELECT id FROM pipeline_runs WHERE id = ${runRef}` : [];
  const runId: string | null = run ? String(run.id) : null;
  const taskRef = payload.museStage === "facade" ? uuidOrNull(payload.facadeTaskId) : null;
  const [task] = taskRef ? await sql`SELECT id, thread_id FROM muse_tasks WHERE id = ${taskRef}` : [];
  const taskId: string | null = task ? String(task.id) : null;
  const threadId: string | null = task && task.thread_id ? String(task.thread_id) : null;
  if (!runId && !taskId) return false;
  const stage = typeof payload.museStage === "string" ? payload.museStage.slice(0, 40) : typeof payload.stage === "string" ? payload.stage.slice(0, 40) : "agent-task";
  let attempt = workspaceAttemptOf(payload, 0);
  if (attempt === 0) {
    // A run's produce task has no attempt number of its own: count the run's earlier workspaces of that stage.
    const [c] = runId ? await sql`SELECT count(*)::int AS n FROM run_workspaces WHERE run_id = ${runId} AND stage = ${stage} AND job_id <> ${jobId}` : [{ n: 0 }];
    attempt = Number(c?.n ?? 0) + 1;
  }
  const artifactId = String(art.id);
  // The artifact row has the sha256 the portal computed while storing the file; it is the one the next worker checks.
  const sha256 = String(art.sha256);
  const bytes = Number(art.bytes);
  await sql`
    INSERT INTO run_workspaces (artifact_id, job_id, run_id, facade_task_id, thread_id, stage, attempt, sha256, bytes, files, manifest)
    VALUES (${artifactId}, ${jobId}, ${runId}, ${taskId}, ${threadId}, ${stage}, ${attempt}, ${sha256}, ${bytes}, ${manifest.files},
            ${JSON.stringify(manifest.list)}::text::jsonb)
    ON CONFLICT (artifact_id) DO NOTHING
  `;
  return true;
}

/** The newest workspace of a run (optionally of one stage), or null. */
export async function latestRunWorkspace(runId: string, stage?: string): Promise<RunWorkspace | null> {
  if (!UUID_RE.test(runId)) return null;
  const st = stage ?? null;
  const [r] = await db()`
    SELECT artifact_id, sha256, attempt, job_id, files, bytes, created_at FROM run_workspaces
    WHERE run_id = ${runId} AND facade_task_id IS NULL AND (${st}::text IS NULL OR stage = ${st}::text)
    ORDER BY created_at DESC LIMIT 1
  `;
  return r ? toWorkspace(r) : null;
}

/**
 * The newest workspace of a facade task, or null. Only the task's own attempts: a thread holds other tasks too, and
 * their files are not this task's previous version (threadId is accepted for the inputs route rule, not used here).
 */
export async function latestTaskWorkspace(taskId: string, _threadId?: string | null): Promise<RunWorkspace | null> {
  if (!UUID_RE.test(taskId)) return null;
  const [r] = await db()`
    SELECT artifact_id, sha256, attempt, job_id, files, bytes, created_at FROM run_workspaces
    WHERE facade_task_id = ${taskId}
    ORDER BY created_at DESC LIMIT 1
  `;
  return r ? toWorkspace(r) : null;
}

/**
 * Whether a job may download a workspace artifact as an input: the artifact is a recorded workspace of the job's own
 * facade task, or of another task in the same thread. The caller has already checked the artifact is in the job's
 * own payload.inputs.
 */
export async function workspaceInputAllowed(jobPayload: Record<string, unknown>, artifactId: string): Promise<boolean> {
  if (!UUID_RE.test(artifactId)) return false;
  const taskId = jobPayload.museStage === "facade" ? uuidOrNull(jobPayload.facadeTaskId) : null;
  if (!taskId) return false;
  const [r] = await db()`
    SELECT 1 AS ok FROM run_workspaces w
    WHERE w.artifact_id = ${artifactId}
      AND (w.facade_task_id = ${taskId} OR w.thread_id = (SELECT t.thread_id FROM muse_tasks t WHERE t.id = ${taskId}))
    LIMIT 1
  `;
  return Boolean(r);
}
