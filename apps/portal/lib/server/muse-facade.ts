import "server-only";
import { db } from "./db.ts";
import { audit } from "./audit.ts";
import { addJobEvent, cancelJob, createJob } from "./jobs.ts";
import { findRunByCode } from "./agent-keys.ts";
import { loadLibrary, loadPublished, pinsForJob } from "./hermes-skills-gateway.ts";
import { museFlagOn, readArtifactText } from "./muse-tasks.ts";
import { STAGE_ORDER } from "./runs.ts";
import { contentTypeFor } from "./storage.ts";
import { can, type AgentTier } from "../studio/agent-keys.ts";
import { artifactPath, canSeeRun, POLL_INTERVAL_MS, ToolError, type ToolContext, type ToolOutput } from "../studio/agent-mcp.ts";
import { mergePins, publishedVersionsOf } from "../studio/hermes-skills-gateway.ts";
import { resolveSuccessor } from "../studio/muse-retry.ts";
import { artifactRole, withWorkspaceRestore } from "../studio/run-workspace.ts";
import { taskWorkspaceOfLastFinished } from "./run-workspace.ts";
import { listWorkerReadiness } from "./worker-ready.ts";
import { MUSE_RESULT_MAX_BYTES } from "../studio/muse-task.ts";
import { facadeTimeoutSec } from "../studio/muse-facade.ts";
import {
  answerDecisions,
  appendThreadSummary,
  askToTask,
  stillRequest,
  type StillArgs,
  asFacadeState,
  asFacadeType,
  buildFacadeContext,
  canonicalRequest,
  cancelOutcome,
  contextRefText,
  createArgsToTask,
  decideAutoContinue,
  decideReplyIdempotency,
  decideTaskIdempotency,
  deriveFacadeStatus,
  FACADE_EVENT_PREFIXES,
  FACADE_JOB_PRIORITY,
  FACADE_TASK_TYPES,
  facadeTaskTier,
  facadePayload,
  facadeRunScope,
  hermesContinueReply,
  isFacadePayload,
  lateAsksOf,
  likePrefix,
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
  TASK_WRITTEN_PREFIX,
  TERMINAL_STATES,
  taskView,
  transitionEvents,
  validateCancelArgs,
  validateCreateTaskArgs,
  validateReplyArgs,
  waitForFacade,
  type AskArgs,
  type AskFact,
  type AutoContinueSkip,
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
  type HermesAskState,
  type LateAsk,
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
 * The owner's door (migration 0033): a person in the portal creates, answers and cancels a task through the SAME
 * functions the agent tools use (createFacadeTask, taskReply, taskCancel), so validation, idempotency, the context bundle,
 * the readiness 503 and the events are one code path. An owner task has created_by_user instead of agent_key_id, so it
 * matches no agent key: staff keys and the portal see it, a non-staff key gets the same 404 as for any task not its own.
 * The owner acts as a staff context (OWNER_CONTEXT) and each owner action is audited with the user.
 *
 * Hermes answering late: a job that ends while a hermes-ask is still open leaves its task needs_input ("waiting for
 * Hermes's answer to HA-xxxx") instead of done. When the answer arrives, continueAfterHermes starts the follow-up attempt
 * through the reply path, at most once per ask (decideAutoContinue), never for a cancelled task, and records it.
 *
 * Nothing here touches pipeline_runs or pipeline_stages: a facade task reads a run, it never changes one.
 */

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err)).replace(/\s+/g, " ").slice(0, 300);
const FINAL_JOB = new Set(["succeeded", "failed", "cancelled"]);
const NOT_FOUND = "No such Muse task for this key";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** How many of a job's newest status events (blockers, progress steps, DONE seen) a status read looks at. */
const STATUS_EVENTS = 500;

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
  createdByUser: string | null;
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
    createdByUser: (r.created_by_user as string | null) ?? null,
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
    ? r.refs.flatMap((x: unknown) =>
        isRecord(x) && typeof x.ref === "string"
          ? [{ ref: x.ref, ...(typeof x.summary === "string" ? { summary: x.summary } : {}), ...(isRecord(x.skill) && typeof x.skill.id === "string" && typeof x.skill.version === "string" && typeof x.skill.sha256 === "string" ? { skill: { id: x.skill.id, version: x.skill.version, sha256: x.skill.sha256, source: x.skill.source === "hermes-published" ? ("hermes-published" as const) : ("library" as const) } } : {}) }]
          : [],
      )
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

/**
 * Whether a key may see an artifact: one of a facade task it owns, or one of a run it may see. A run's files are found
 * the way the bridge finds them: by the job's payload runId, or by the work order (renders, pictures) the job belongs
 * to. Staff sees all.
 */
async function artifactVisible(artifactId: string, who: { tier: AgentTier; keyId: string }): Promise<Record<string, unknown> | null> {
  const sql = db();
  const [a] = await sql`
    SELECT a.id, a.name, a.content_type, a.bytes, a.sha256, a.storage_path,
      j.payload->>'museStage' AS muse_stage, j.payload->>'facadeTaskId' AS facade_task_id, j.payload->>'runId' AS run_id,
      (SELECT w.run_id::text FROM work_orders w WHERE w.job_id = a.job_id AND w.run_id IS NOT NULL LIMIT 1) AS order_run_id
    FROM artifacts a LEFT JOIN jobs j ON j.id = a.job_id
    WHERE a.id = ${artifactId}::uuid
  `;
  if (!a) return null;
  if (can(who.tier, "staff")) return a;
  if (a.muse_stage === "facade" && typeof a.facade_task_id === "string" && UUID_RE.test(a.facade_task_id)) {
    const [t] = await sql`SELECT agent_key_id FROM muse_tasks WHERE id = ${a.facade_task_id}::uuid`;
    if (t && canSeeRun(who.tier, who.keyId, (t.agent_key_id as string | null) ?? null)) return a;
  }
  for (const runId of [a.run_id, a.order_run_id]) {
    // A payload runId is not always a run (the owner's test task says "test"): only a uuid is looked up.
    if (typeof runId !== "string" || !UUID_RE.test(runId)) continue;
    const [r] = await sql`SELECT agent_key_id FROM pipeline_runs WHERE id = ${runId}::uuid`;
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
    } else if (r.kind === "skill") {
      const lib = await loadLibrary();
      const s = lib.skills.find((x) => x.id === r.skillId);
      // A skill Hermes published comes first (a published id is never a library id, see publishIdClash).
      const pubs = s ? [] : publishedVersionsOf(await loadPublished(), r.skillId);
      if (pubs.length > 0) {
        const p = r.version ? pubs.find((x) => x.version === r.version) : pubs[0];
        if (!p) throw new ToolError(422, `context_refs: ${contextRefText(r).slice(0, 80)}: ${pubs[0]!.id} is published at ${pubs.slice(0, 10).map((x) => x.version).join(", ")}`);
        out.push({
          ref: `skill:${p.id}@${p.version}`,
          summary: `Skill ${p.id}@${p.version} (published by Hermes ${p.createdAt.slice(0, 10)}, sha256 ${p.sha256.slice(0, 12)}): ${p.description.slice(0, 200)}`,
          skill: { id: p.id, version: p.version, sha256: p.sha256, source: "hermes-published" },
        });
        continue;
      }
      if (!s) {
        const note = "Skills only listed by Hermes have no content or version here, so they cannot be pinned. Name a skill from the studio library or one Hermes published with skills_publish.";
        throw new ToolError(422, `context_refs: ${contextRefText(r).slice(0, 80)} is not a skill in the studio library or a published one. ${note}`);
      }
      if (r.version && r.version !== s.version) throw new ToolError(422, `context_refs: ${contextRefText(r).slice(0, 80)}: ${s.id} is vendored at version ${s.version} only`);
      out.push({
        ref: `skill:${s.id}@${s.version}`,
        summary: `Skill ${s.id}@${s.version} (${s.status}, sha256 ${s.sha256.slice(0, 12)}): ${s.description.slice(0, 200)}`,
        skill: { id: s.id, version: s.version, sha256: s.sha256, source: "library" },
      });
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
      // A still capture renders its scene in headless Chromium, and on a machine with no GPU that rasterises on the CPU:
      // the conversation budget kills a capture that is merely slow, and the stall watchdog (worker 0.33.0) is what
      // catches a stuck one. Anything that does not render keeps the conversation budget.
      timeoutSec: facadeTimeoutSec(req.still),
    });
    // A typed worker operation never goes into the agent inbox or a free-form prompt.
    if (req.still) payload.stillOperation = req.still;
    // A reply (attempt 2 and later) starts from what the last finished attempt made (run workspace, worker 0.25.0),
    // and from nothing when that attempt kept no workspace: an older one is not the version being revised.
    const previous = task.attempt > 1 ? await taskWorkspaceOfLastFinished(task.id).catch(() => null) : null;
    const jobId = await createJob({ type: "agent-task", payload: withWorkspaceRestore(payload, previous),
      ...(req.still ? { capability: req.still.kind === "capture" ? "muse-still" as const : "muse-attach" as const } : {}), priority: FACADE_JOB_PRIORITY[req.priority], preferredWorkerId, createdBy: null });
    const attached = await sql.begin(async (tx) => {
      // Under the row lock this UPDATE takes, a cancel either landed first (no attach) or sees this job and stops it.
      const rows = await tx`
        UPDATE muse_tasks SET current_job_id = ${jobId}, updated_at = now()
        WHERE id = ${task.id} AND status <> 'cancelled' AND NOT cancel_requested RETURNING id
      `;
      await tx`UPDATE muse_threads SET context_version = ${bundle.version}, context_hash = ${bundle.hash}, updated_at = now() WHERE id = ${thread.id}`;
      return rows.length > 0;
    });
    // Cancelled while the job was being made: the job must not run for a task nobody waits on.
    if (!attached) {
      await cancelJob(jobId);
      const rows = await sql`UPDATE muse_tasks SET status = 'cancelled', updated_at = now() WHERE id = ${task.id} AND status <> 'cancelled' RETURNING id`;
      if (rows.length > 0) await appendEvent(task.id, "task.cancelled", null, { from: task.status, reason: "cancelled while the attempt was queued" });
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

/** The asks to Hermes a job made, as lateAsksOf reads them. */
async function asksOfJob(jobId: string): Promise<AskFact[]> {
  const rows = await db()`SELECT ticket, status, error, answered_at, continued_at FROM hermes_asks WHERE job_id = ${jobId} ORDER BY created_at`;
  return rows.map((r) => ({
    ticket: String(r.ticket),
    status: String(r.status) as HermesAskState,
    error: (r.error as string | null) ?? null,
    resolvedAt: r.answered_at ? new Date(r.answered_at as string | Date) : null,
    continuedAt: r.continued_at ? new Date(r.continued_at as string | Date) : null,
  }));
}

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

  const [j] = await sql`SELECT status, progress, message, error, cancel_requested, result, finished_at FROM jobs WHERE id = ${jobId}`;
  if (!j) return { task, view: plain() };
  // Only the events the status needs, newest first then put back in order: blockers and progress steps can come late in
  // a long job, after hundreds of other events. "TASK.md written" comes early, so it is checked on its own.
  const patterns = FACADE_EVENT_PREFIXES.map(likePrefix);
  const events = (
    await sql`
      SELECT level, message FROM (
        SELECT id, level, message FROM job_events WHERE job_id = ${jobId} AND message LIKE ANY(${patterns}::text[])
        ORDER BY id DESC LIMIT ${STATUS_EVENTS}
      ) t ORDER BY id
    `
  ).map((e) => ({ level: String(e.level), message: String(e.message) }));
  const [w] = await sql`SELECT EXISTS (SELECT 1 FROM job_events WHERE job_id = ${jobId} AND message LIKE ${likePrefix(TASK_WRITTEN_PREFIX)}) AS written`;
  const taskWritten = w?.written === true;
  const facts: FacadeJobFacts = {
    status: String(j.status),
    progress: j.progress === null || j.progress === undefined ? null : Number(j.progress),
    message: (j.message as string | null) ?? null,
    error: (j.error as string | null) ?? null,
    cancelRequested: j.cancel_requested === true,
    supersededBy: null,
    result: j.result ?? null,
  };
  // Asks to Hermes still open when the job ended keep a succeeded job from being done.
  const lateAsks = facts.status === "succeeded" ? lateAsksOf(await asksOfJob(jobId), j.finished_at ? new Date(j.finished_at as string | Date) : null) : [];
  const view = deriveFacadeStatus({ task: { status: task.status, cancelRequested: task.cancelRequested }, job: facts, events, taskWritten, lateAsks });
  if (view.status === task.status && view.status === "needs_input" && (view.error ?? null) !== task.error && lateAsks.length > 0) {
    // Still waiting, but the ask failed (or the failure was cleared): the error shown with the task follows the ask.
    await sql`UPDATE muse_tasks SET error = ${view.error ?? null}, updated_at = now() WHERE id = ${task.id} AND status = 'needs_input'`;
    return { task: { ...task, error: view.error ?? null }, view };
  }
  if (view.status === task.status || view.status === "superseded") return { task, view };

  const next = view.status;
  const prev = task.status;
  let result: FacadeResult | null = null;
  let questions: ReturnType<typeof parseQuestions> = [];
  if (next === "done" || next === "needs_input") result = await readResult(jobId, task.type, next === "done");
  if (next === "needs_input") questions = parseQuestions(isRecord(facts.result) ? facts.result.questions : null);
  const error = next === "failed" || next === "timed_out" ? (facts.error ?? view.message) : (view.error ?? null);
  if (next === "done" && result) {
    // The skill versions this task read, plus the ones it was pinned to by a skill: reference. Only when there are any.
    const pinned = (await loadThread(task.threadId)).refs.flatMap((r) => (r.skill ? [r.skill] : []));
    const used = mergePins([...(await pinsForJob(jobId)), ...pinned]);
    if (used.length > 0) result = { ...result, skills_used: used };
  }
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
    if (t) {
      await syncTask(taskId);
      // An answer that came in before the task was seen waiting still starts the follow-up.
      await continueAfterHermes(jobId);
    }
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

/** Who makes a task: an agent key (the default) or a person in the portal. */
interface Creator {
  userId: string | null;
}
const KEY_CREATOR: Creator = { userId: null };

async function priorTask(keyId: string, requestId: string, creator: Creator): Promise<TaskRecord | null> {
  const [r] = creator.userId
    ? await db()`SELECT * FROM muse_tasks WHERE created_by_user = ${creator.userId} AND request_id = ${requestId}`
    : await db()`SELECT * FROM muse_tasks WHERE agent_key_id = ${keyId} AND request_id = ${requestId}`;
  return r ? toTask(r) : null;
}

/**
 * Creates a task and queues its first attempt. A repeated request_id with the same request returns the same task (even
 * when Muse is not ready now); a different request is a 409. Muse not ready is a 503 with the reasons, before anything
 * is written.
 */
async function createFacadeTask(
  tool: string,
  req: FacadeTaskRequest,
  requestId: string,
  canonical: Record<string, unknown>,
  ctx: ToolContext,
  creator: Creator = KEY_CREATOR,
): Promise<{ task: TaskRecord; replayed: boolean }> {
  // A review of a named run is the review tier's, through any tool; the toolbox only checked the tool's own tier.
  const needed = facadeTaskTier(req);
  if (!can(ctx.tier, needed)) throw new ToolError(403, `A review task on a run needs a ${needed} key; this key is ${ctx.tier}. Leave out run_id, or use a ${needed} key.`);
  const hash = requestHash(canonical);
  const prior = await priorTask(ctx.keyId, requestId, creator);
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
  let preferred = await workerIdByName(req.agent, true);
  if (req.still?.kind === "attach") {
    const [source] = await db()`SELECT j.worker_id FROM muse_tasks t JOIN jobs j ON j.id = t.current_job_id
      WHERE t.id = ${req.still.parent} AND t.agent_key_id = ${ctx.keyId}`;
    preferred = source?.worker_id ? String(source.worker_id) : null;
    const workers = (await facadeWorkers()).filter(w => w.id === preferred);
    const reasons = museFacadeRefusals({ portalFlag: museFlagOn(), workers, capabilities: ["muse-attach"] });
    if (!preferred || !workers.length || reasons.length) throw new ToolError(503, "Original worker unavailable for approved attachment", reasons);
  }

  let created: TaskRecord;
  try {
    created = await db().begin(async (tx) => {
      let threadId = thread?.id ?? "";
      if (!threadId) {
        const [th] = await tx`
          INSERT INTO muse_threads (agent_key_id, objective, permissions)
          VALUES (${creator.userId ? null : ctx.keyId}, ${req.objective}, ${JSON.stringify(req.permissions)}::text::jsonb)
          RETURNING id
        `;
        threadId = String(th!.id);
      }
      const [t] = creator.userId
        ? await tx`
            INSERT INTO muse_tasks (agent_key_id, created_by_user, request_id, request_hash, type, objective, request, run_id, thread_id, deadline_at)
            VALUES (NULL, ${creator.userId}::uuid, ${requestId}, ${hash}, ${req.type}, ${req.objective}, ${JSON.stringify(req)}::text::jsonb,
              ${run?.id ?? null}::uuid, ${threadId}, ${req.deadlineAt ?? null}::timestamptz)
            ON CONFLICT (created_by_user, request_id) WHERE created_by_user IS NOT NULL DO NOTHING
            RETURNING *
          `
        : await tx`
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
    const winner = await priorTask(ctx.keyId, requestId, creator);
    if (!winner) throw new ToolError(409, "This request_id is being used by a call that is still running; try again in a moment.");
    return replayOrConflict(winner, hash);
  }
  await startAttempt(created, preferred);
  await audit(
    creator.userId
      ? { userId: creator.userId, action: "muse_task.create", target: created.id, detail: { code: created.code, type: created.type, runId: created.runId } }
      : { userId: null, action: `agent.${tool}`, target: created.id, detail: { agentKeyId: ctx.keyId, keyName: ctx.keyName, code: created.code, type: created.type, runId: created.runId } },
  ).catch((err) => console.error("audit failed", errorText(err)));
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
  // The same verdict the Workers page shows: the worker's report plus the inbox test that proves its wake. Without it a
  // caller can see "online" for an agent that has never woken, which is the state that cost a batch of tasks.
  const readiness = new Map((await listWorkerReadiness()).map((r) => [r.id, r]));
  const facts = workers.map((w) => {
    const r = readiness.get(w.id);
    return { ...w, readiness: r ? { state: r.badge.state, reason: r.reason, wakeProved: r.wakeProved } : null };
  });
  const reasons = museFacadeRefusals({ portalFlag: museFlagOn(), workers });
  return {
    value: {
      accepting: reasons.length === 0,
      reasons,
      task_types: [...FACADE_TASK_TYPES],
      max_wait_s: MAX_FACADE_WAIT_SECONDS,
      agents: shapeCapabilities(facts, running),
    },
  };
}

async function stillTool(args: StillArgs, ctx: ToolContext): Promise<ToolOutput> {
  const parent = args.taskId || args.taskCode ? await findTask(args, ctx) : null;
  if (parent && parent.agentKeyId !== ctx.keyId) throw new ToolError(404, NOT_FOUND);
  if (args.sha256) {
    if (!parent) throw new ToolError(422, "A source task is required");
    return createAndWait("muse_attach_artifact", stillRequest({kind: "attach", parent: parent.id, sha256: args.sha256}), args, ctx);
  }
  return createAndWait("muse_capture_still", stillRequest({kind: "capture", pack: "blocky-story", scene: "plaza", parent: parent?.id}), args, ctx);
}

// Read through the authorised parent. Preserve its original transcript and outcome.
async function linkedView(task: TaskRecord, value: Record<string, unknown>) {
  if (!task.agentKeyId) return value;
  const children = await db()`SELECT id, code, status, request->'still'->>'kind' AS operation,
      CASE WHEN status = 'done' THEN result->'artifacts' END AS artifacts, error
    FROM muse_tasks WHERE agent_key_id = ${task.agentKeyId} AND request->'still'->>'parent' = ${task.id}
    ORDER BY created_at DESC LIMIT 20`;
  return children.length ? { ...value, linked_results: children.map(c => ({task_id: c.id, code: c.code,
    operation: c.operation, status: c.status, artifacts: c.artifacts ?? [], error: c.error})) } : value;
}

async function taskStatus(args: TaskRef, ctx: ToolContext): Promise<ToolOutput> {
  const task = await findTask(args, ctx);
  return { value: await linkedView(task, viewOf(await syncTask(task.id))) };
}

async function taskWait(args: WaitArgs, ctx: ToolContext): Promise<ToolOutput> {
  const task = await findTask(args, ctx);
  const value = await linkedView(task, await waitView(task.id, args.waitSeconds));
  const settled = SETTLED_STATES.has(asFacadeState(value.status));
  return { value: settled ? value : { ...value, wait_ended: true, note: "The wait ended before the task settled. This is not a failure: call muse_task_wait again." } };
}

/** A reply request_id seen before on this task: the same reply replays (null: not seen), a different one is a 409. */
async function priorReply(taskId: string, requestId: string, hash: string): Promise<ToolOutput | null> {
  const prior = await db()`SELECT detail FROM muse_task_events WHERE task_id = ${taskId} AND kind = 'task.replied' AND detail->>'request_id' = ${requestId}`;
  const decision = decideReplyIdempotency(
    prior.map((p) => ({ requestId, hash: isRecord(p.detail) && typeof p.detail.hash === "string" ? p.detail.hash : "" })),
    requestId,
    hash,
  );
  if (decision.kind === "conflict") throw new ToolError(409, decision.message);
  if (decision.kind === "replay") return { value: { ...viewOf(await syncTask(taskId)), replayed: true, note: "This request_id already sent this reply; it was not sent again." } };
  return null;
}

/** Who sent a reply or a cancel when it is not an agent key: the owner (userId) or the portal itself (Hermes's late answer). */
interface Actor {
  userId: string | null;
  action: string;
}

async function taskReply(args: ReplyArgs, ctx: ToolContext, actor?: Actor): Promise<ToolOutput> {
  const sql = db();
  const found = await findTask(args, ctx);
  if (found.request.still) throw new ToolError(409, "Still operations cannot be resumed by a message. Use a new explicit request.");
  const hash = replyHash(args);
  const replay = await priorReply(found.id, args.requestId, hash);
  if (replay) return replay;

  const { task, view } = await syncTask(found.id);
  let jobFinished = true;
  if (task.currentJobId) {
    const [j] = await sql`SELECT status FROM jobs WHERE id = ${task.currentJobId}`;
    jobFinished = !j || FINAL_JOB.has(String(j.status));
  }
  const allowed = replyDecision(view.status, jobFinished, task.cancelRequested);
  if (!allowed.ok) throw new ToolError(allowed.status, allowed.message);
  if (view.status !== task.status) throw new ToolError(409, "The task changed while replying; read it with muse_task_status and try again.");
  await refuseUnlessReady(task.request.capabilities);

  const at = new Date().toISOString();
  const oldJobId = task.currentJobId;
  const claimed = await sql.begin(async (tx) => {
    // A cancel asked for in the meantime wins: the claim never clears it.
    const rows = await tx`
      UPDATE muse_tasks SET status = 'queued', attempt = attempt + 1, current_job_id = NULL, result = NULL, questions = NULL, error = NULL, updated_at = now()
      WHERE id = ${task.id} AND status = ${task.status} AND attempt = ${task.attempt} AND NOT cancel_requested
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
  if (!claimed) {
    // Lost to a concurrent call. The same reply sent twice at once: the winner's reply is this one, so replay it.
    const again = await priorReply(task.id, args.requestId, hash);
    if (again) return again;
    throw new ToolError(409, "The task changed while replying; read it with muse_task_status and try again.");
  }

  const preferred = await workerIdByName(claimed.request.agent, false);
  const jobId = await startAttempt(claimed, preferred);
  if (jobId && oldJobId) await appendEvent(task.id, "task.superseded", oldJobId, { from: oldJobId, to: jobId, reason: "reply" });
  await audit(
    actor
      ? { userId: actor.userId, action: actor.action, target: task.id, detail: { code: task.code, attempt: claimed.attempt } }
      : { userId: null, action: "agent.muse_task_reply", target: task.id, detail: { agentKeyId: ctx.keyId, keyName: ctx.keyName, code: task.code, attempt: claimed.attempt } },
  ).catch((err) => console.error("audit failed", errorText(err)));
  return { value: { ...viewOf(await syncTask(task.id)), replayed: false } };
}

/**
 * Cancels a task. The decision is made under the task row's lock, so it cannot interleave with a reply's claim or an
 * attempt being attached (both update the same row): whichever comes second sees what the first wrote. A task with no
 * job left to stop is cancelled in that same statement; a queued or running job is cancelled after it (cancelJob: a
 * queued job at once, a running one at its next heartbeat), and a job attached later is refused by the attach guard.
 */
async function taskCancel(args: CancelArgs, ctx: ToolContext, actor?: Actor): Promise<ToolOutput> {
  const sql = db();
  const found = await findTask(args, ctx);
  const before = await syncTask(found.id);
  const reason = args.reason ? args.reason.slice(0, 500) : null;
  const plan = await sql.begin(async (tx) => {
    const [r] = await tx`SELECT status, current_job_id FROM muse_tasks WHERE id = ${found.id} FOR UPDATE`;
    if (!r) return null;
    const status = asFacadeState(r.status);
    const jobId = (r.current_job_id as string | null) ?? null;
    const [j] = jobId ? await tx`SELECT status, cancel_requested FROM jobs WHERE id = ${jobId}` : [];
    const jobStatus = j ? String(j.status) : null;
    const outcome = cancelOutcome(status, jobStatus);
    if (outcome === "final") return { outcome, status, jobId: null, stopJob: false };
    const live = jobStatus === "queued" || jobStatus === "running";
    if (!live) {
      // No job left to stop (none yet, or the attempt ended and waits on VEN): the task is cancelled here.
      await tx`UPDATE muse_tasks SET cancel_requested = true, status = 'cancelled', updated_at = now() WHERE id = ${found.id}`;
      await tx`INSERT INTO muse_task_events (task_id, kind, job_id, detail) VALUES (${found.id}, 'task.cancelled', ${jobId}, ${JSON.stringify({ from: status, reason })}::text::jsonb)`;
    } else {
      await tx`UPDATE muse_tasks SET cancel_requested = true, updated_at = now() WHERE id = ${found.id}`;
    }
    // A job already asked to cancel is not asked again (one "Cancel requested" event on its timeline).
    return { outcome, status, jobId, stopJob: live && j?.cancel_requested !== true };
  });
  if (!plan) throw new ToolError(404, NOT_FOUND);
  if (plan.outcome === "final") {
    return { value: { ...viewOf(before), cancel: { outcome: "already_final", message: `This task is already ${plan.status}; nothing was cancelled.` } } };
  }
  if (plan.stopJob && plan.jobId) await cancelJob(plan.jobId);
  const after = await syncTask(found.id);
  await audit(
    actor
      ? { userId: actor.userId, action: actor.action, target: found.id, detail: { code: found.code, outcome: after.view.status, reason } }
      : { userId: null, action: "agent.muse_task_cancel", target: found.id, detail: { agentKeyId: ctx.keyId, keyName: ctx.keyName, code: found.code, outcome: after.view.status, reason } },
  ).catch((err) => console.error("audit failed", errorText(err)));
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
  muse_capture_still: stillTool,
  muse_attach_artifact: stillTool,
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
// The owner's door and Hermes's late answers

/**
 * The context an owner action runs in: staff, so the owner sees every task and run, with no key behind it. The key id is
 * empty on purpose: an owner task is stored with created_by_user and never with an agent key.
 */
const OWNER_CONTEXT: ToolContext = { keyId: "", keyName: "portal owner", tier: "staff", inlineImages: false };

function refuseInput(issues: readonly string[]): never {
  throw new ToolError(422, issues.join("; "), [...issues]);
}

/**
 * The owner creates a task from the portal. Same function as muse_create_task, so the same validation (including the
 * school-data guard on every text), idempotency on (user, request_id), readiness 503 and context bundle. `raw` has the
 * muse_create_task fields (request_id, type, objective, ...). Returns the task handle as the tools do.
 */
export async function ownerCreateTask(userId: string, raw: unknown): Promise<Record<string, unknown>> {
  const checked = validateCreateTaskArgs(raw);
  if (!checked.ok) refuseInput(checked.issues);
  const args = checked.value;
  const { task, replayed } = await createFacadeTask("muse_create_task", createArgsToTask(args), args.requestId, canonicalRequest("muse_create_task", args), OWNER_CONTEXT, { userId });
  return { ...(await waitView(task.id, 0)), replayed };
}

/** The owner answers a task that waits for input: the muse_task_reply path, with the owner as the sender. */
export async function ownerReplyTask(userId: string, raw: unknown): Promise<Record<string, unknown>> {
  const checked = validateReplyArgs(raw);
  if (!checked.ok) refuseInput(checked.issues);
  return (await taskReply(checked.value, OWNER_CONTEXT, { userId, action: "muse_task.reply" })).value as Record<string, unknown>;
}

/** The owner cancels a task: the muse_task_cancel path, with the owner as the sender. */
export async function ownerCancelTask(userId: string, raw: unknown): Promise<Record<string, unknown>> {
  const checked = validateCancelArgs(raw);
  if (!checked.ok) refuseInput(checked.issues);
  return (await taskCancel(checked.value, OWNER_CONTEXT, { userId, action: "muse_task.cancel" })).value as Record<string, unknown>;
}

/** The task a code names, with its status brought up to date: the owner's reads start here. */
export async function ownerSyncTask(taskId: string): Promise<{ task: TaskRecord; view: FacadeStatusView }> {
  return syncTask(taskId);
}

export type { TaskRecord };

/**
 * Hermes answered an ask (or a job ended): if the task waits for exactly this, start the follow-up attempt through the
 * reply path. Returns "continued" or why not. Never throws. The decision is decideAutoContinue; the reply request_id is
 * built from the tickets, so even two racing calls send one reply (the second replays or is refused as the task moved).
 */
export async function continueAfterHermes(jobId: string, ticket?: string): Promise<"continued" | AutoContinueSkip | "job_running" | "failed_to_start"> {
  try {
    const sql = db();
    const [j] = await sql`SELECT status, payload FROM jobs WHERE id = ${jobId}`;
    if (!j || !isFacadePayload(j.payload)) return "no_task";
    if (!FINAL_JOB.has(String(j.status))) return "job_running";
    const taskId = String((j.payload as Record<string, unknown>).facadeTaskId);
    const [row] = await sql`SELECT id FROM muse_tasks WHERE id = ${taskId}`;
    if (!row) return "no_task";
    // Bring the task up to date first: it may be waiting only now.
    const { task } = await syncTask(taskId);
    const [fin] = await sql`SELECT finished_at FROM jobs WHERE id = ${jobId}`;
    const late: LateAsk[] = lateAsksOf(await asksOfJob(jobId), fin?.finished_at ? new Date(fin.finished_at as string | Date) : null);
    const decision = decideAutoContinue({ task: { status: task.status, cancelRequested: task.cancelRequested, currentJobId: task.currentJobId, questionCount: Array.isArray(task.questions) ? task.questions.length : 0 }, jobId, ...(ticket ? { ticket } : {}), late });
    if (decision.action === "skip") return decision.reason;

    const asks = await sql`SELECT ticket, question, answer FROM hermes_asks WHERE job_id = ${jobId} AND ticket = ANY(${decision.tickets}::text[]) ORDER BY created_at`;
    const reply = hermesContinueReply(asks.map((a) => ({ ticket: String(a.ticket), question: String(a.question), answer: String(a.answer ?? "") })));
    try {
      const out = await taskReply({ taskId: task.id, requestId: reply.requestId, message: reply.message, answers: reply.answers }, OWNER_CONTEXT, { userId: null, action: "muse_task.hermes_continue" });
      const attempt = isRecord(out.value) ? Number(out.value.attempt ?? 0) : 0;
      // Only the call that marks the asks records the event: a racing call that got a replay marks nothing.
      const marked = await sql`UPDATE hermes_asks SET continued_at = now() WHERE job_id = ${jobId} AND ticket = ANY(${decision.tickets}::text[]) AND continued_at IS NULL RETURNING ticket`;
      if (marked.length > 0) await appendEvent(task.id, "task.hermes_continued", jobId, { ok: true, tickets: decision.tickets, attempt });
      return "continued";
    } catch (err) {
      // Not ready, or the task moved: it stays needs_input and VEN can reply by hand. The event says why.
      const error = err instanceof ToolError ? err.message : errorText(err);
      await appendEvent(task.id, "task.hermes_continued", jobId, { ok: false, tickets: decision.tickets, error: error.slice(0, 300) });
      return "failed_to_start";
    }
  } catch (err) {
    console.error("Hermes follow-up failed", jobId, errorText(err));
    return "failed_to_start";
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Artifacts for the agent door

/**
 * A run file run_result lists (run workspace, worker 0.25.0): the workspace, the page bundle or a rendered video of a
 * run or facade task this key may see (artifactVisible). Any other artifact is null here, so this adds only the files
 * run_result names to what /api/agent/artifacts/<id> serves.
 */
export async function runFileForAgent(artifactId: string, who: { tier: AgentTier; keyId: string }) {
  const a = await artifactVisible(artifactId, who);
  if (!a) return null;
  const role = artifactRole(String(a.name), String(a.content_type ?? ""));
  if (role !== "workspace" && role !== "page" && role !== "video") return null;
  return {
    content_type: contentTypeFor(a.name as string, (a.content_type as string | null) ?? null),
    bytes: a.bytes as number | string | null,
    sha256: (a.sha256 as string | null) ?? null,
    storage_path: a.storage_path as string,
  };
}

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
  if (!a || typeof a.facade_task_id !== "string" || !UUID_RE.test(a.facade_task_id)) return null;
  const [t] = await sql`SELECT agent_key_id FROM muse_tasks WHERE id = ${a.facade_task_id}::uuid`;
  if (!t || !canSeeRun(who.tier, who.keyId, (t.agent_key_id as string | null) ?? null)) return null;
  return {
    content_type: contentTypeFor(a.name as string, (a.content_type as string | null) ?? null),
    bytes: a.bytes as number | string | null,
    sha256: (a.sha256 as string | null) ?? null,
    storage_path: a.storage_path as string,
  };
}
