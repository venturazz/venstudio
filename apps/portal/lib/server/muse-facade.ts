import "server-only";
import { db } from "./db.ts";
import { audit } from "./audit.ts";
import { addJobEvent, cancelJob, createJob } from "./jobs.ts";
import { findRunByCode } from "./agent-keys.ts";
import { museFlagOn, readArtifactText } from "./muse-tasks.ts";
import { STAGE_ORDER } from "./runs.ts";
import { contentTypeFor } from "./storage.ts";
import { can, type AgentTier } from "../studio/agent-keys.ts";
import { artifactPath, canSeeRun, POLL_INTERVAL_MS, ToolError, type ToolContext, type ToolOutput } from "../studio/agent-mcp.ts";
import { resolveSuccessor } from "../studio/muse-retry.ts";
import { MUSE_RESULT_MAX_BYTES } from "../studio/muse-task.ts";
import {
  answerDecisions,
  appendThreadSummary,
  askToTask,
  asFacadeState,
  asFacadeType,
  buildFacadeContext,
  canonicalRequest,
  cancelOutcome,
  contextRefText,
  createArgsToTask,
  decideReplyIdempotency,
  decideTaskIdempotency,
  deriveFacadeStatus,
  FACADE_JOB_PRIORITY,
  FACADE_TASK_TYPES,
  facadePayload,
  facadeRunScope,
  isFacadePayload,
  MAX_FACADE_WAIT_SECONDS,
  mergeDecisions,
  museFacadeRefusals,
  normalizeFacadeResult,
  parseQuestions,
  proposeToTask,
  readDecisions,
  readTaskRequest,
  replyDecision,
  replyHash,
  requestHash,
  reviewRunToTask,
  SETTLED_STATES,
  shapeCapabilities,
  TERMINAL_STATES,
  taskView,
  transitionEvents,
  waitForFacade,
  type AskArgs,
  type CancelArgs,
  type ContextRef,
  type CreateTaskArgs,
  type FacadeEventKind,
  type FacadeJobFacts,
  type FacadeResult,
  type FacadeRunSummary,
  type FacadeState,
  type FacadeStatusView,
  type FacadeTaskRequest,
  type FacadeTaskRow,
  type FacadeTaskType,
  type FacadeWorkerFacts,
  type ListArgs,
  type ProposeArgs,
  type ReplyArgs,
  type ResolvedRef,
  type ReviewRunArgs,
  type RunRef,
  type TaskRef,
  type ThreadDecision,
  type ThreadReply,
  type WaitArgs,
} from "../studio/muse-facade.ts";

/**
 * The database side of the Muse facade (the rules and their tests are in studio/muse-facade.ts, the picture in
 * docs/agent-mcp.md). An agent key gives Muse a task; the task is a row in muse_tasks and each attempt is one
 * agent-task job on the normal worker queue, so a Muse worker claims it like any other job.
 *
 * The flow: muse_create_task (and muse_ask, muse_review_run, muse_propose) checks idempotency, readiness, the run,
 * the thread and the references, records the task, builds the context files (OBJECTIVE.md, THREAD.md, CONTEXT.json)
 * and queues the job. The facade status is derived from the job on every read (syncTask) and when the job finishes
 * (facadeJobFinished from the job finish hook); a change is written to the task row and recorded in muse_task_events
 * when it is observed, not at the exact moment it happened. muse_task_reply appends VEN's answers to the thread and
 * starts the next attempt as a new job.
 *
 * Nothing here touches pipeline_runs or pipeline_stages: a facade task reads a run, it never changes one.
 */

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err)).replace(/\s+/g, " ").slice(0, 300);
const FINAL_JOB = new Set(["succeeded", "failed", "cancelled"]);
const NOT_FOUND = "No such Muse task for this key";

// ---------------------------------------------------------------------------------------------------------------
// Rows

interface TaskRecord extends FacadeTaskRow {
  type: FacadeTaskType;
  agentKeyId: string | null;
  status: FacadeState;
  currentJobId: string | null;
  cancelRequested: boolean;
  requestId: string;
  requestHash: string;
  request: FacadeTaskRequest;
  deadlineAt: string | null;
}

function toTask(r: Record<string, unknown>): TaskRecord {
  const type = asFacadeType(r.type);
  const objective = String(r.objective ?? "");
  return {
    id: String(r.id),
    code: String(r.code),
    type,
    objective,
    runId: (r.run_id as string | null) ?? null,
    threadId: String(r.thread_id),
    attempt: Number(r.attempt ?? 1),
    createdAt: r.created_at as Date,
    updatedAt: r.updated_at as Date,
    result: r.result ?? null,
    questions: r.questions ?? null,
    error: (r.error as string | null) ?? null,
    agentKeyId: (r.agent_key_id as string | null) ?? null,
    status: asFacadeState(r.status),
    currentJobId: (r.current_job_id as string | null) ?? null,
    cancelRequested: r.cancel_requested === true,
    requestId: String(r.request_id ?? ""),
    requestHash: String(r.request_hash ?? ""),
    request: readTaskRequest(r.request, { type, objective }),
    deadlineAt: r.deadline_at instanceof Date ? r.deadline_at.toISOString() : null,
  };
}

interface ThreadRecord {
  id: string;
  agentKeyId: string | null;
  objective: string;
  summary: string;
  decisions: ThreadDecision[];
  openQuestions: string[];
  refs: ResolvedRef[];
  contextVersion: number;
  contextHash: string | null;
}

function toThread(r: Record<string, unknown>): ThreadRecord {
  const refs = Array.isArray(r.refs)
    ? r.refs.flatMap((x: unknown) => (isRecord(x) && typeof x.ref === "string" ? [{ ref: x.ref, ...(typeof x.summary === "string" ? { summary: x.summary } : {}) }] : []))
    : [];
  return {
    id: String(r.id),
    agentKeyId: (r.agent_key_id as string | null) ?? null,
    objective: String(r.objective ?? ""),
    summary: String(r.summary ?? ""),
    decisions: readDecisions(r.decisions),
    openQuestions: Array.isArray(r.open_questions) ? r.open_questions.filter((q: unknown): q is string => typeof q === "string") : [],
    refs,
    contextVersion: Number(r.context_version ?? 0),
    contextHash: (r.context_hash as string | null) ?? null,
  };
}

async function loadThread(threadId: string): Promise<ThreadRecord> {
  const [r] = await db()`SELECT * FROM muse_threads WHERE id = ${threadId}`;
  if (!r) throw new Error("The task's thread is missing");
  return toThread(r);
}

async function appendEvent(taskId: string, kind: FacadeEventKind, jobId: string | null, detail: Record<string, unknown> = {}) {
  await db()`INSERT INTO muse_task_events (task_id, kind, job_id, detail) VALUES (${taskId}, ${kind}, ${jobId}, ${JSON.stringify(detail)}::text::jsonb)`;
}

/** The task a call names, only if this key may see it (own tasks; staff all). Anything else is the same 404. */
async function findTask(ref: TaskRef, ctx: ToolContext): Promise<TaskRecord> {
  const sql = db();
  const rows = ref.taskId ? await sql`SELECT * FROM muse_tasks WHERE id = ${ref.taskId}` : ref.taskCode ? await sql`SELECT * FROM muse_tasks WHERE code = ${ref.taskCode}` : [];
  const task = rows[0] ? toTask(rows[0]) : null;
  if (!task || !canSeeRun(ctx.tier, ctx.keyId, task.agentKeyId)) throw new ToolError(404, NOT_FOUND);
  return task;
}

// ---------------------------------------------------------------------------------------------------------------
// Readiness and workers

async function facadeWorkers(): Promise<FacadeWorkerFacts[]> {
  const rows = await db()`SELECT id, name, status, job_types, version, last_seen_at, capabilities FROM workers WHERE status <> 'revoked' ORDER BY name`;
  const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  return rows.map((r) => ({
    id: String(r.id),
    name: String(r.name),
    status: String(r.status),
    jobTypes: strings(r.job_types),
    capabilities: strings(r.capabilities),
    version: typeof r.version === "string" ? r.version : null,
    lastSeenAt: r.last_seen_at ? new Date(r.last_seen_at as string | Date) : null,
  }));
}

/** Why Muse cannot take a facade task now, or []: the portal flag, a ready worker at 0.23.0 or later, the capabilities. */
export async function facadeReadiness(capabilities: readonly string[] = []): Promise<string[]> {
  return museFacadeRefusals({ portalFlag: museFlagOn(), workers: await facadeWorkers(), capabilities });
}

async function refuseUnlessReady(capabilities: readonly string[]) {
  const reasons = await facadeReadiness(capabilities);
  if (reasons.length > 0) throw new ToolError(503, `Muse cannot take a task right now: ${reasons[0]}`, reasons);
}

/** The worker a task names as its soft preference. `strict` (at creation) refuses an unknown name with 404. */
async function workerIdByName(name: string, strict: boolean): Promise<string | null> {
  if (name === "any") return null;
  const [w] = await db()`SELECT id FROM workers WHERE name = ${name} AND status <> 'revoked' ORDER BY last_seen_at DESC NULLS LAST LIMIT 1`;
  if (!w && strict) throw new ToolError(404, `No Muse worker is named ${name.slice(0, 80)}. Call muse_capabilities for the names, or use "any".`);
  return w ? String(w.id) : null;
}

// ---------------------------------------------------------------------------------------------------------------
// Runs, threads and references

interface VisibleRun {
  id: string;
  code: string | null;
  topic: string;
  state: string;
}

/** The run a task names, with the same rule as the run tools: own runs, staff all; anything else is 404. */
async function visibleRun(ref: RunRef, ctx: ToolContext): Promise<VisibleRun> {
  let id = ref.runId ?? "";
  if (!id && ref.runCode) id = (await findRunByCode(ref.runCode))?.id ?? "";
  const rows = id ? await db()`SELECT id, code, topic, state, agent_key_id FROM pipeline_runs WHERE id = ${id}` : [];
  const r = rows[0];
  if (!r || !canSeeRun(ctx.tier, ctx.keyId, (r.agent_key_id as string | null) ?? null)) throw new ToolError(404, "No such run for this key");
  return { id: String(r.id), code: (r.code as string | null) ?? null, topic: String(r.topic ?? ""), state: String(r.state ?? "") };
}

/** A short run summary for CONTEXT.json: the newest state of each stage. The rest stays behind get-run. */
async function runSummary(runId: string): Promise<FacadeRunSummary | null> {
  const sql = db();
  const [r] = await sql`SELECT id, code, topic, state FROM pipeline_runs WHERE id = ${runId}`;
  if (!r) return null;
  const rows = await sql`SELECT DISTINCT ON (stage) stage, state FROM pipeline_stages WHERE run_id = ${runId} AND state <> 'skipped' ORDER BY stage, attempt DESC`;
  const order = (s: string) => {
    const i = STAGE_ORDER.indexOf(s);
    return i < 0 ? 99 : i;
  };
  const stages = rows.map((s) => ({ stage: String(s.stage), state: String(s.state) })).sort((a, b) => order(a.stage) - order(b.stage));
  return { id: String(r.id), code: (r.code as string | null) ?? null, topic: String(r.topic ?? ""), state: String(r.state ?? ""), stages };
}

/** Whether a key may see an artifact: one of a facade task it owns, or one of a run it may see. Staff sees all. */
async function artifactVisible(artifactId: string, who: { tier: AgentTier; keyId: string }): Promise<Record<string, unknown> | null> {
  const sql = db();
  const [a] = await sql`
    SELECT a.id, a.name, a.content_type, a.bytes, a.sha256, a.storage_path,
      j.payload->>'museStage' AS muse_stage, j.payload->>'facadeTaskId' AS facade_task_id, j.payload->>'runId' AS run_id
    FROM artifacts a LEFT JOIN jobs j ON j.id = a.job_id
    WHERE a.id = ${artifactId}
  `;
  if (!a) return null;
  if (can(who.tier, "staff")) return a;
  if (a.muse_stage === "facade" && typeof a.facade_task_id === "string") {
    const [t] = await sql`SELECT agent_key_id FROM muse_tasks WHERE id::text = ${a.facade_task_id}`;
    if (t && canSeeRun(who.tier, who.keyId, (t.agent_key_id as string | null) ?? null)) return a;
  }
  if (typeof a.run_id === "string") {
    const [r] = await sql`SELECT agent_key_id FROM pipeline_runs WHERE id::text = ${a.run_id}`;
    if (r && canSeeRun(who.tier, who.keyId, (r.agent_key_id as string | null) ?? null)) return a;
  }
  return null;
}

/** The context references, each checked against what this key may see; a reference it may not see is a 422 naming it. */
async function resolveRefs(refs: readonly ContextRef[], ctx: ToolContext): Promise<ResolvedRef[]> {
  const out: ResolvedRef[] = [];
  const refuse = (r: ContextRef) => new ToolError(422, `context_refs: ${contextRefText(r).slice(0, 80)} is not something this key may see`);
  for (const r of refs) {
    if (r.kind === "note") {
      out.push({ ref: r.text });
    } else if (r.kind === "run") {
      const run = await visibleRun(r, ctx).catch((err: unknown) => {
        if (err instanceof ToolError) throw refuse(r);
        throw err;
      });
      out.push({ ref: `run:${run.code ?? run.id}`, summary: `Run ${run.code ?? run.id} (${run.state}): ${run.topic.slice(0, 300)}` });
    } else if (r.kind === "task") {
      const [t] = await db()`SELECT code, type, status, objective, agent_key_id, result FROM muse_tasks WHERE code = ${r.taskCode}`;
      if (!t || !canSeeRun(ctx.tier, ctx.keyId, (t.agent_key_id as string | null) ?? null)) throw refuse(r);
      const res = isRecord(t.result) && typeof t.result.summary === "string" && t.result.summary ? ` Result: ${t.result.summary.slice(0, 200)}` : "";
      out.push({ ref: `task:${String(t.code)}`, summary: `${String(t.type)} task, ${String(t.status)}: ${String(t.objective).slice(0, 200)}${res}` });
    } else {
      const a = await artifactVisible(r.artifactId, ctx);
      if (!a) throw refuse(r);
      out.push({ ref: `artifact:${r.artifactId}`, summary: `${String(a.name)} (${String(a.content_type)}, ${Number(a.bytes)} bytes), fetch ${artifactPath(r.artifactId)}` });
    }
  }
  return out;
}

function mergeRefs(existing: readonly ResolvedRef[], added: readonly ResolvedRef[]): ResolvedRef[] {
  const out = [...existing];
  for (const r of added) if (!out.some((x) => x.ref === r.ref)) out.push(r);
  return out.slice(-40);
}

/** VEN's replies in a thread, oldest first, from the task.replied events of its tasks. */
async function threadReplies(threadId: string): Promise<ThreadReply[]> {
  const rows = await db()`
    SELECT t.code, e.detail, e.created_at FROM muse_task_events e JOIN muse_tasks t ON t.id = e.task_id
    WHERE t.thread_id = ${threadId} AND e.kind = 'task.replied' ORDER BY e.id
  `;
  return rows.flatMap((r) => {
    const d = isRecord(r.detail) ? r.detail : {};
    if (typeof d.message !== "string") return [];
    const answers = Array.isArray(d.answers)
      ? d.answers.flatMap((a: unknown) => (isRecord(a) && typeof a.answer === "string" ? [{ answer: a.answer, ...(typeof a.question === "string" ? { question: a.question } : {}) }] : []))
      : [];
    return [{ taskCode: String(r.code), at: r.created_at instanceof Date ? r.created_at.toISOString() : null, message: d.message, answers }];
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Attempts

/**
 * Queues one attempt of a task: builds the context bundle from the thread, creates the agent-task job and points the
 * task at it. A job that cannot be created marks the task failed with the reason, so no task waits on nothing.
 * Returns the job id, or null when it failed.
 */
async function startAttempt(task: TaskRecord, preferredWorkerId: string | null): Promise<string | null> {
  const sql = db();
  try {
    const thread = await loadThread(task.threadId);
    const req = task.request;
    const run = task.runId && req.permissions.readRun ? await runSummary(task.runId) : null;
    const refs = task.runId && !req.permissions.readRun ? mergeRefs(thread.refs, [{ ref: `run:${task.runId}`, summary: "Named only: read_run is false for this task" }]) : thread.refs;
    const bundle = buildFacadeContext({
      task: {
        code: task.code,
        type: task.type,
        objective: task.objective,
        constraints: req.constraints,
        deliverables: req.deliverables,
        acceptanceCriteria: req.acceptanceCriteria,
        permissions: req.permissions,
      },
      thread: { objective: thread.objective, summary: thread.summary, decisions: thread.decisions, openQuestions: thread.openQuestions, contextVersion: thread.contextVersion, contextHash: thread.contextHash },
      run,
      refs,
      answers: await threadReplies(thread.id),
    });
    const payload = facadePayload({
      taskId: task.id,
      code: task.code,
      type: task.type,
      runId: facadeRunScope(task.runId, req.permissions),
      files: bundle.files,
      priority: req.priority,
      deadline: task.deadlineAt,
      attempt: task.attempt,
    });
    const jobId = await createJob({ type: "agent-task", payload, priority: FACADE_JOB_PRIORITY[req.priority], preferredWorkerId, createdBy: null });
    const attached = await sql.begin(async (tx) => {
      const rows = await tx`UPDATE muse_tasks SET current_job_id = ${jobId}, updated_at = now() WHERE id = ${task.id} AND status <> 'cancelled' RETURNING id`;
      await tx`UPDATE muse_threads SET context_version = ${bundle.version}, context_hash = ${bundle.hash}, updated_at = now() WHERE id = ${thread.id}`;
      return rows.length > 0;
    });
    // Cancelled while the job was being made: the job must not run for a task nobody waits on.
    if (!attached) {
      await cancelJob(jobId);
      return null;
    }
    await addJobEvent(jobId, "info", `Muse task ${task.code}, attempt ${task.attempt}`);
    return jobId;
  } catch (err) {
    const reason = errorText(err);
    console.error("could not queue the job of a Muse task", task.code, reason);
    const error = `The task's job could not be queued: ${reason}`;
    const rows = await sql`UPDATE muse_tasks SET status = 'failed', error = ${error}, updated_at = now() WHERE id = ${task.id} AND status <> 'cancelled' RETURNING id`;
    if (rows.length > 0) await appendEvent(task.id, "task.failed", null, { error });
    return null;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Status

/** The answer of a finished job: result.json read back and normalised, with the job's other files as artifacts. */
async function readResult(jobId: string, type: FacadeTaskType, required: boolean): Promise<FacadeResult | null> {
  const rows = await db()`SELECT id, name, sha256, storage_path FROM artifacts WHERE job_id = ${jobId} ORDER BY created_at`;
  const files = rows.map((a) => ({ id: String(a.id), name: String(a.name), sha256: (a.sha256 as string | null) ?? null, path: String(a.storage_path) }));
  const res = [...files].reverse().find((f) => f.name === "agent-result.json");
  if (!res && !required) return null;
  const text = res ? await readArtifactText(res.path, MUSE_RESULT_MAX_BYTES) : null;
  let parsed: unknown = null;
  if (text !== null) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }
  const uploaded = files.filter((f) => f.name !== "agent-result.json").map((f) => ({ name: f.name, url: artifactPath(f.id), sha256: f.sha256 }));
  return normalizeFacadeResult(parsed, uploaded, type);
}

const SETTLE_PATCH: ReadonlySet<FacadeState> = new Set<FacadeState>(["done", "needs_input", "failed", "timed_out", "cancelled"]);

/**
 * Reads a task's current job (following a retry to its clone), derives the facade status, and when it changed writes
 * the row and appends the transition events. On done the thread gets a summary line and Muse's decisions; on
 * needs_input the thread's open questions are Muse's questions. Concurrent readers are safe: the write only happens
 * when the stored status is still the one this reader started from.
 */
export async function syncTask(taskId: string): Promise<{ task: TaskRecord; view: FacadeStatusView }> {
  const sql = db();
  const [row] = await sql`SELECT * FROM muse_tasks WHERE id = ${taskId}`;
  if (!row) throw new ToolError(404, NOT_FOUND);
  let task = toTask(row);
  const plain = () => deriveFacadeStatus({ task: { status: task.status, cancelRequested: task.cancelRequested }, job: null, events: [] });
  // Cancelled is final: a job that still finishes afterwards does not bring the task back.
  if (task.status === "cancelled" || !task.currentJobId) return { task, view: plain() };

  const firstJob = task.currentJobId;
  const jobId = await resolveSuccessor(firstJob, async (id) => {
    const [r] = await sql`SELECT result FROM jobs WHERE id = ${id}`;
    return r ? (r.result ?? null) : undefined;
  });
  if (jobId !== firstJob) {
    // The clone path in server/jobs.ts normally moved the task already; this covers a retry it did not see.
    const moved = await sql`UPDATE muse_tasks SET current_job_id = ${jobId}, updated_at = now() WHERE id = ${task.id} AND current_job_id = ${firstJob} RETURNING id`;
    if (moved.length > 0) await appendEvent(task.id, "task.superseded", firstJob, { from: firstJob, to: jobId });
    task = { ...task, currentJobId: jobId };
  }

  const [j] = await sql`SELECT status, progress, message, error, cancel_requested, result FROM jobs WHERE id = ${jobId}`;
  if (!j) return { task, view: plain() };
  const events = (await sql`SELECT level, message FROM job_events WHERE job_id = ${jobId} ORDER BY id LIMIT 500`).map((e) => ({ level: String(e.level), message: String(e.message) }));
  const facts: FacadeJobFacts = {
    status: String(j.status),
    progress: j.progress === null || j.progress === undefined ? null : Number(j.progress),
    message: (j.message as string | null) ?? null,
    error: (j.error as string | null) ?? null,
    cancelRequested: j.cancel_requested === true,
    supersededBy: null,
    result: j.result ?? null,
  };
  const view = deriveFacadeStatus({ task: { status: task.status, cancelRequested: task.cancelRequested }, job: facts, events });
  if (view.status === task.status || view.status === "superseded") return { task, view };

  const next = view.status;
  const prev = task.status;
  let result: FacadeResult | null = null;
  let questions: ReturnType<typeof parseQuestions> = [];
  if (next === "done" || next === "needs_input") result = await readResult(jobId, task.type, next === "done");
  if (next === "needs_input") questions = parseQuestions(isRecord(facts.result) ? facts.result.questions : null);
  const error = next === "failed" || next === "timed_out" ? (facts.error ?? view.message) : null;
  const resultJson = result ? JSON.stringify(result) : null;
  const questionsJson = questions.length > 0 ? JSON.stringify(questions) : null;

  const written = await sql.begin(async (tx) => {
    // Settling writes the answer; leaving a settled state (a manual retry from the Jobs page) clears the old one.
    const rows = SETTLE_PATCH.has(next) || SETTLE_PATCH.has(prev)
      ? await tx`
          UPDATE muse_tasks SET status = ${next}, result = ${resultJson}::text::jsonb, questions = ${questionsJson}::text::jsonb, error = ${error}, updated_at = now()
          WHERE id = ${task.id} AND status = ${prev} RETURNING *
        `
      : await tx`UPDATE muse_tasks SET status = ${next}, updated_at = now() WHERE id = ${task.id} AND status = ${prev} RETURNING *`;
    if (rows.length === 0) return null;
    const detail = JSON.stringify({ from: prev, to: next, message: view.message.slice(0, 500) });
    for (const kind of transitionEvents(prev, next)) {
      await tx`INSERT INTO muse_task_events (task_id, kind, job_id, detail) VALUES (${task.id}, ${kind}, ${jobId}, ${detail}::text::jsonb)`;
    }
    for (const a of (next === "done" ? (result?.artifacts ?? []) : []).slice(0, 20)) {
      await tx`INSERT INTO muse_task_events (task_id, kind, job_id, detail) VALUES (${task.id}, 'task.artifact.created', ${jobId}, ${JSON.stringify(a)}::text::jsonb)`;
    }
    if (next === "needs_input") {
      await tx`UPDATE muse_threads SET open_questions = ${JSON.stringify(questions.map((q) => q.question))}::text::jsonb, updated_at = now() WHERE id = ${task.threadId}`;
    } else if (next === "done" && result) {
      const [th] = await tx`SELECT summary, decisions FROM muse_threads WHERE id = ${task.threadId} FOR UPDATE`;
      if (th) {
        const at = new Date().toISOString();
        const summary = appendThreadSummary(String(th.summary ?? ""), task.code, result.summary || result.answer);
        const decisions = mergeDecisions(readDecisions(th.decisions), result.decisions.map((d) => ({ decision: d, by: "muse", at })));
        await tx`
          UPDATE muse_threads SET summary = ${summary}, decisions = ${JSON.stringify(decisions)}::text::jsonb, open_questions = '[]'::jsonb, updated_at = now()
          WHERE id = ${task.threadId}
        `;
      }
    }
    return rows[0] ? toTask(rows[0]) : null;
  });
  if (!written) {
    // Another reader wrote first: read what it wrote.
    const [again] = await sql`SELECT * FROM muse_tasks WHERE id = ${taskId}`;
    return { task: again ? toTask(again) : task, view };
  }
  return { task: written, view };
}

/** The job finish hook for a facade job (production.ts onJobFinished). Never throws. */
export async function facadeJobFinished(jobId: string): Promise<void> {
  try {
    const [j] = await db()`SELECT payload FROM jobs WHERE id = ${jobId}`;
    const payload: unknown = j?.payload;
    if (!j || !isFacadePayload(payload)) return;
    const taskId = String((payload as Record<string, unknown>).facadeTaskId);
    const [t] = await db()`SELECT id FROM muse_tasks WHERE id = ${taskId}`;
    if (t) await syncTask(taskId);
  } catch (err) {
    console.error("Muse task finish hook failed", jobId, errorText(err));
  }
}

function viewOf(s: { task: TaskRecord; view: FacadeStatusView }): Record<string, unknown> {
  return taskView(s.task, s.view);
}

async function waitView(taskId: string, waitSeconds: number): Promise<Record<string, unknown>> {
  const maxMs = Math.min(Math.max(0, waitSeconds), MAX_FACADE_WAIT_SECONDS) * 1000;
  const out = await waitForFacade(
    async () => {
      const s = await syncTask(taskId);
      return { status: s.view.status, value: viewOf(s) };
    },
    { maxMs, intervalMs: POLL_INTERVAL_MS },
  );
  return out.value;
}

// ---------------------------------------------------------------------------------------------------------------
// Creating a task

/** A lost insert race inside the transaction: the transaction rolls back and the caller replays the winner. */
class RaceLost extends Error {}

async function replayOrConflict(prior: TaskRecord, hash: string): Promise<{ task: TaskRecord; replayed: true }> {
  const decision = decideTaskIdempotency(hash, prior.requestHash);
  if (decision.kind === "conflict") throw new ToolError(409, decision.message);
  return { task: prior, replayed: true };
}

async function priorTask(keyId: string, requestId: string): Promise<TaskRecord | null> {
  const [r] = await db()`SELECT * FROM muse_tasks WHERE agent_key_id = ${keyId} AND request_id = ${requestId}`;
  return r ? toTask(r) : null;
}

/**
 * Creates a task and queues its first attempt. A repeated request_id with the same request returns the same task (even
 * when Muse is not ready now); a different request is a 409. Muse not ready is a 503 with the reasons, before anything
 * is written.
 */
async function createFacadeTask(tool: string, req: FacadeTaskRequest, requestId: string, canonical: Record<string, unknown>, ctx: ToolContext): Promise<{ task: TaskRecord; replayed: boolean }> {
  const hash = requestHash(canonical);
  const prior = await priorTask(ctx.keyId, requestId);
  if (prior) return replayOrConflict(prior, hash);

  await refuseUnlessReady(req.capabilities);
  const run = req.run ? await visibleRun(req.run, ctx) : null;
  let thread: ThreadRecord | null = null;
  if (req.threadId) {
    const [th] = await db()`SELECT * FROM muse_threads WHERE id = ${req.threadId}`;
    thread = th ? toThread(th) : null;
    if (!thread || !canSeeRun(ctx.tier, ctx.keyId, thread.agentKeyId)) throw new ToolError(404, "No such thread for this key");
  }
  const refs = await resolveRefs(req.contextRefs, ctx);
  const preferred = await workerIdByName(req.agent, true);

  let created: TaskRecord;
  try {
    created = await db().begin(async (tx) => {
      let threadId = thread?.id ?? "";
      if (!threadId) {
        const [th] = await tx`
          INSERT INTO muse_threads (agent_key_id, objective, permissions)
          VALUES (${ctx.keyId}, ${req.objective}, ${JSON.stringify(req.permissions)}::text::jsonb)
          RETURNING id
        `;
        threadId = String(th!.id);
      }
      const [t] = await tx`
        INSERT INTO muse_tasks (agent_key_id, request_id, request_hash, type, objective, request, run_id, thread_id, deadline_at)
        VALUES (${ctx.keyId}, ${requestId}, ${hash}, ${req.type}, ${req.objective}, ${JSON.stringify(req)}::text::jsonb,
          ${run?.id ?? null}::uuid, ${threadId}, ${req.deadlineAt ?? null}::timestamptz)
        ON CONFLICT (agent_key_id, request_id) DO NOTHING
        RETURNING *
      `;
      if (!t) throw new RaceLost();
      if (refs.length > 0) {
        await tx`UPDATE muse_threads SET refs = ${JSON.stringify(mergeRefs(thread?.refs ?? [], refs))}::text::jsonb, updated_at = now() WHERE id = ${threadId}`;
      }
      await tx`INSERT INTO muse_task_events (task_id, kind, detail) VALUES (${t.id}, 'task.created', ${JSON.stringify({ tool, attempt: 1, type: req.type })}::text::jsonb)`;
      return toTask(t);
    });
  } catch (err) {
    if (!(err instanceof RaceLost)) throw err;
    const winner = await priorTask(ctx.keyId, requestId);
    if (!winner) throw new ToolError(409, "This request_id is being used by a call that is still running; try again in a moment.");
    return replayOrConflict(winner, hash);
  }
  await startAttempt(created, preferred);
  await audit({ userId: null, action: `agent.${tool}`, target: created.id, detail: { agentKeyId: ctx.keyId, keyName: ctx.keyName, code: created.code, type: created.type, runId: created.runId } }).catch((err) =>
    console.error("audit failed", errorText(err)),
  );
  return { task: created, replayed: false };
}

async function createAndWait(tool: string, req: FacadeTaskRequest, args: { requestId: string; waitSeconds?: number }, ctx: ToolContext): Promise<ToolOutput> {
  const { task, replayed } = await createFacadeTask(tool, req, args.requestId, canonicalRequest(tool, args), ctx);
  const value = await waitView(task.id, args.waitSeconds ?? 0);
  return {
    value: {
      ...value,
      replayed,
      ...(replayed ? { note: "This request_id already made this task; it was not created again." } : {}),
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Tools

async function museCapabilities(): Promise<ToolOutput> {
  const workers = (await facadeWorkers()).filter((w) => w.jobTypes.includes("agent-task"));
  const counts = await db()`
    SELECT worker_id, count(*)::int AS n FROM jobs
    WHERE type = 'agent-task' AND status = 'running' AND worker_id IS NOT NULL
    GROUP BY worker_id
  `;
  const running: Record<string, number> = {};
  for (const c of counts) running[String(c.worker_id)] = Number(c.n);
  const reasons = museFacadeRefusals({ portalFlag: museFlagOn(), workers });
  return {
    value: {
      accepting: reasons.length === 0,
      reasons,
      task_types: [...FACADE_TASK_TYPES],
      max_wait_s: MAX_FACADE_WAIT_SECONDS,
      agents: shapeCapabilities(workers, running),
    },
  };
}

async function taskStatus(args: TaskRef, ctx: ToolContext): Promise<ToolOutput> {
  const task = await findTask(args, ctx);
  return { value: viewOf(await syncTask(task.id)) };
}

async function taskWait(args: WaitArgs, ctx: ToolContext): Promise<ToolOutput> {
  const task = await findTask(args, ctx);
  const value = await waitView(task.id, args.waitSeconds);
  const settled = SETTLED_STATES.has(asFacadeState(value.status));
  return { value: settled ? value : { ...value, wait_ended: true, note: "The wait ended before the task settled. This is not a failure: call muse_task_wait again." } };
}

async function taskReply(args: ReplyArgs, ctx: ToolContext): Promise<ToolOutput> {
  const sql = db();
  const found = await findTask(args, ctx);
  const hash = replyHash(args);
  const prior = await sql`SELECT detail FROM muse_task_events WHERE task_id = ${found.id} AND kind = 'task.replied' AND detail->>'request_id' = ${args.requestId}`;
  const decision = decideReplyIdempotency(
    prior.map((p) => ({ requestId: args.requestId, hash: isRecord(p.detail) && typeof p.detail.hash === "string" ? p.detail.hash : "" })),
    args.requestId,
    hash,
  );
  if (decision.kind === "conflict") throw new ToolError(409, decision.message);
  if (decision.kind === "replay") return { value: { ...viewOf(await syncTask(found.id)), replayed: true, note: "This request_id already sent this reply; it was not sent again." } };

  const { task, view } = await syncTask(found.id);
  let jobFinished = true;
  if (task.currentJobId) {
    const [j] = await sql`SELECT status FROM jobs WHERE id = ${task.currentJobId}`;
    jobFinished = !j || FINAL_JOB.has(String(j.status));
  }
  const allowed = replyDecision(view.status, jobFinished);
  if (!allowed.ok) throw new ToolError(allowed.status, allowed.message);
  if (view.status !== task.status) throw new ToolError(409, "The task changed while replying; read it with muse_task_status and try again.");
  await refuseUnlessReady(task.request.capabilities);

  const at = new Date().toISOString();
  const oldJobId = task.currentJobId;
  const claimed = await sql.begin(async (tx) => {
    const rows = await tx`
      UPDATE muse_tasks SET status = 'queued', attempt = attempt + 1, current_job_id = NULL, result = NULL, questions = NULL, error = NULL,
        cancel_requested = false, updated_at = now()
      WHERE id = ${task.id} AND status = ${task.status} AND attempt = ${task.attempt}
      RETURNING *
    `;
    if (rows.length === 0) return null;
    const detail = { request_id: args.requestId, hash, message: args.message, answers: args.answers, attempt: task.attempt + 1, after: task.status };
    await tx`INSERT INTO muse_task_events (task_id, kind, job_id, detail) VALUES (${task.id}, 'task.replied', ${oldJobId}, ${JSON.stringify(detail)}::text::jsonb)`;
    const [th] = await tx`SELECT decisions FROM muse_threads WHERE id = ${task.threadId} FOR UPDATE`;
    const decisions = mergeDecisions(readDecisions(th?.decisions), answerDecisions(args.answers, at));
    await tx`UPDATE muse_threads SET decisions = ${JSON.stringify(decisions)}::text::jsonb, open_questions = '[]'::jsonb, updated_at = now() WHERE id = ${task.threadId}`;
    return rows[0] ? toTask(rows[0]) : null;
  });
  if (!claimed) throw new ToolError(409, "The task changed while replying; read it with muse_task_status and try again.");

  const preferred = await workerIdByName(claimed.request.agent, false);
  const jobId = await startAttempt(claimed, preferred);
  if (jobId && oldJobId) await appendEvent(task.id, "task.superseded", oldJobId, { from: oldJobId, to: jobId, reason: "reply" });
  await audit({ userId: null, action: "agent.muse_task_reply", target: task.id, detail: { agentKeyId: ctx.keyId, keyName: ctx.keyName, code: task.code, attempt: claimed.attempt } }).catch((err) =>
    console.error("audit failed", errorText(err)),
  );
  return { value: { ...viewOf(await syncTask(task.id)), replayed: false } };
}

async function taskCancel(args: CancelArgs, ctx: ToolContext): Promise<ToolOutput> {
  const sql = db();
  const found = await findTask(args, ctx);
  const { task, view } = await syncTask(found.id);
  let jobStatus: string | null = null;
  if (task.currentJobId) {
    const [j] = await sql`SELECT status FROM jobs WHERE id = ${task.currentJobId}`;
    jobStatus = j ? String(j.status) : null;
  }
  const outcome = cancelOutcome(view.status, jobStatus);
  if (outcome === "final") {
    return { value: { ...viewOf({ task, view }), cancel: { outcome: "already_final", message: `This task is already ${view.status}; nothing was cancelled.` } } };
  }
  const reason = args.reason ? args.reason.slice(0, 500) : null;
  await sql`UPDATE muse_tasks SET cancel_requested = true, updated_at = now() WHERE id = ${task.id}`;
  // cancelJob: a queued job is cancelled now, a running one is told at its next heartbeat (asked once only).
  if (task.currentJobId && (jobStatus === "queued" || jobStatus === "running") && view.status !== "cancel_requested") await cancelJob(task.currentJobId);
  if (outcome === "now" && jobStatus !== "queued") {
    // No job left to stop (none yet, or the attempt ended and waits on VEN): the task is cancelled here.
    const rows = await sql`UPDATE muse_tasks SET status = 'cancelled', updated_at = now() WHERE id = ${task.id} AND status = ${task.status} RETURNING id`;
    if (rows.length > 0) await appendEvent(task.id, "task.cancelled", task.currentJobId, { from: task.status, reason });
  }
  const after = await syncTask(task.id);
  await audit({ userId: null, action: "agent.muse_task_cancel", target: task.id, detail: { agentKeyId: ctx.keyId, keyName: ctx.keyName, code: task.code, outcome: after.view.status, reason } }).catch((err) =>
    console.error("audit failed", errorText(err)),
  );
  const cancelled = after.view.status === "cancelled";
  return {
    value: {
      ...viewOf(after),
      cancel: {
        outcome: cancelled ? "cancelled" : "cancel_requested",
        message: cancelled ? "The task is cancelled." : "Cancel requested: the running attempt stops at its next check. Call muse_task_status to see it end.",
      },
    },
  };
}

async function listTasks(args: ListArgs, ctx: ToolContext): Promise<ToolOutput> {
  const sql = db();
  const staff = can(ctx.tier, "staff");
  const rows = args.status
    ? await sql`SELECT * FROM muse_tasks WHERE (${staff}::boolean OR agent_key_id = ${ctx.keyId}) AND status = ${args.status} ORDER BY created_at DESC LIMIT ${args.limit}`
    : await sql`SELECT * FROM muse_tasks WHERE (${staff}::boolean OR agent_key_id = ${ctx.keyId}) ORDER BY created_at DESC LIMIT ${args.limit}`;
  const tasks: Record<string, unknown>[] = [];
  for (const r of rows) {
    const t = toTask(r);
    const s = TERMINAL_STATES.has(t.status) ? { task: t, view: deriveFacadeStatus({ task: { status: t.status, cancelRequested: t.cancelRequested }, job: null, events: [] }) } : await syncTask(t.id);
    if (args.status && s.view.status !== args.status) continue;
    // The list stays small: the full result is one muse_task_status away.
    const { result: _result, ...rest } = viewOf(s);
    tasks.push({ ...rest, has_result: s.task.result !== null });
  }
  return { value: { tasks, count: tasks.length } };
}

/** The ten muse_* handlers, merged into agentToolHandlers in server/agent-tools.ts. */
export const facadeHandlers = {
  muse_capabilities: (_args: Record<string, never>, _ctx: ToolContext) => museCapabilities(),
  muse_ask: (args: AskArgs, ctx: ToolContext) => createAndWait("muse_ask", askToTask(args), args, ctx),
  muse_create_task: (args: CreateTaskArgs, ctx: ToolContext) => createAndWait("muse_create_task", createArgsToTask(args), args, ctx),
  muse_task_status: (args: TaskRef, ctx: ToolContext) => taskStatus(args, ctx),
  muse_task_wait: (args: WaitArgs, ctx: ToolContext) => taskWait(args, ctx),
  muse_task_reply: (args: ReplyArgs, ctx: ToolContext) => taskReply(args, ctx),
  muse_task_cancel: (args: CancelArgs, ctx: ToolContext) => taskCancel(args, ctx),
  muse_list_tasks: (args: ListArgs, ctx: ToolContext) => listTasks(args, ctx),
  muse_review_run: (args: ReviewRunArgs, ctx: ToolContext) => createAndWait("muse_review_run", reviewRunToTask(args), args, ctx),
  muse_propose: (args: ProposeArgs, ctx: ToolContext) => createAndWait("muse_propose", proposeToTask(args), args, ctx),
};

// ---------------------------------------------------------------------------------------------------------------
// Artifacts for the agent door

/**
 * A file of a facade task's job, for the key that owns the task (staff: any), in the form serveStored takes; or null
 * (the route answers 404 for "not found" and "not yours" alike). Only files of facade jobs: run files keep their own
 * rule (stillForAgent).
 */
export async function facadeArtifactForAgent(artifactId: string, who: { tier: AgentTier; keyId: string }) {
  const sql = db();
  const [a] = await sql`
    SELECT a.name, a.content_type, a.bytes, a.sha256, a.storage_path, j.payload->>'facadeTaskId' AS facade_task_id
    FROM artifacts a JOIN jobs j ON j.id = a.job_id
    WHERE a.id = ${artifactId} AND j.type = 'agent-task' AND j.payload->>'museStage' = 'facade'
  `;
  if (!a || typeof a.facade_task_id !== "string") return null;
  const [t] = await sql`SELECT agent_key_id FROM muse_tasks WHERE id::text = ${a.facade_task_id}`;
  if (!t || !canSeeRun(who.tier, who.keyId, (t.agent_key_id as string | null) ?? null)) return null;
  return {
    content_type: contentTypeFor(a.name as string, (a.content_type as string | null) ?? null),
    bytes: a.bytes as number | string | null,
    sha256: (a.sha256 as string | null) ?? null,
    storage_path: a.storage_path as string,
  };
}
