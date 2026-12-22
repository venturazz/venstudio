import "server-only";
import { db } from "./db.ts";
import { audit } from "./audit.ts";
import { listWorkerReadiness } from "./worker-ready.ts";
import { bridgeArtifactFile, runBridgeTool, type BridgeJob } from "./muse-bridge.ts";
import { askReadOnly, hermesAnswerForWorker, refuseReadOnly } from "./hermes-ask.ts";
import { runHermesSkillTool } from "./hermes-skills-gateway.ts";
import { gatherContextPack } from "./connector-context.ts";
import { latestRunWorkspace, taskWorkspaceOfLastFinished } from "./run-workspace.ts";
import { openStored } from "./storage.ts";
import { readinessLine } from "../studio/worker-readiness.ts";
import { facadeTaskScope, runScope } from "../studio/muse-bridge.ts";
import type { HermesSkillTool } from "../studio/hermes-skills-gateway.ts";
import { classifyReadOnlyQuestion } from "../studio/connector-readonly.ts";
import {
  CONNECTOR_LIMITS,
  CONNECTOR_RECENT_JOBS,
  CONNECTOR_MAX_KEYS_PER_WORKER,
  accessModel,
  decideOwnedScope,
  needsRunningTaskMessage,
  CONNECTOR_RECENT_DAYS,
  CONNECTOR_UNAUTHENTICATED_BODY,
  cleanKeyLabel,
  connectorKeyFromHeader,
  connectorKeyPrefix,
  connectorSchoolIssue,
  connectorTool,
  decideBodySize,
  decideConnectorRate,
  decideKeyAccess,
  decideScope,
  decideToolCapability,
  hashConnectorKey,
  newConnectorKey,
  splitTask,
  type Candidate,
  type ConnectorResult,
  type OwnedJob,
  type RunningJob,
} from "../studio/muse-connector.ts";

/**
 * The database side of the native Muse connector (the rules and their tests are in studio/muse-connector.ts, the whole
 * picture in docs/muse-connector.md).
 *
 * Every query here is scoped by the worker the key belongs to. A call is about a job only through decideScope over THIS
 * worker's running jobs, so a key can never reach another worker's job. The tools reuse the per-job bridge
 * (server/muse-bridge.ts runBridgeTool, bridgeArtifactFile, the skill and ask gateways) by building the BridgeJob of the
 * resolved job: no logic is copied. There is no claim and no submit here; jobs are claimed and completed by the worker.
 * The key is never written to the audit log or to any log line.
 */

const asRecord = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const noStore = { "cache-control": "no-store" };

// ---------------------------------------------------------------------------------------------------------------
// Keys

export interface ConnectorKeyRow {
  id: string;
  workerId: string;
  label: string;
  prefix: string;
  createdAt: Date;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
}

function toKey(r: Record<string, unknown>): ConnectorKeyRow {
  return {
    id: String(r.id),
    workerId: String(r.worker_id),
    label: String(r.label),
    prefix: String(r.key_prefix),
    createdAt: r.created_at as Date,
    lastUsedAt: (r.last_used_at as Date | null) ?? null,
    revokedAt: (r.revoked_at as Date | null) ?? null,
  };
}

/** Makes a key for one worker. The secret is returned here and never again: only its hash is stored. */
export async function issueConnectorKey(workerId: string, label: unknown, userId: string | null): Promise<{ ok: true; id: string; secret: string; prefix: string } | { ok: false; error: string }> {
  const sql = db();
  const [w] = await sql`SELECT id, status FROM workers WHERE id = ${workerId}`;
  if (!w || w.status === "revoked") return { ok: false, error: "That worker is not available." };
  const [live] = await sql`SELECT count(*)::int AS n FROM worker_connector_keys WHERE worker_id = ${workerId} AND revoked_at IS NULL`;
  if (Number(live?.n ?? 0) >= CONNECTOR_MAX_KEYS_PER_WORKER) return { ok: false, error: `This worker already has ${CONNECTOR_MAX_KEYS_PER_WORKER} live keys. Revoke one first.` };
  const secret = newConnectorKey();
  const prefix = connectorKeyPrefix(secret);
  const clean = cleanKeyLabel(label);
  const [row] = await sql`
    INSERT INTO worker_connector_keys (worker_id, label, key_prefix, key_hash)
    VALUES (${workerId}, ${clean}, ${prefix}, ${hashConnectorKey(secret)})
    RETURNING id
  `;
  await audit({ userId, workerId, action: "connector_key.created", target: String(row!.id), detail: { label: clean, prefix } });
  return { ok: true, id: String(row!.id), secret, prefix };
}

/** Every key of the given workers (revoked ones too, newest first), for the Workers page. */
export async function listConnectorKeys(workerIds: readonly string[]): Promise<Map<string, ConnectorKeyRow[]>> {
  const out = new Map<string, ConnectorKeyRow[]>();
  if (workerIds.length === 0) return out;
  const rows = await db()`
    SELECT id, worker_id, label, key_prefix, created_at, last_used_at, revoked_at FROM worker_connector_keys
    WHERE worker_id = ANY(${[...workerIds]}::uuid[]) ORDER BY revoked_at IS NOT NULL, created_at DESC
  `;
  for (const r of rows) {
    const k = toKey(r);
    out.set(k.workerId, [...(out.get(k.workerId) ?? []), k]);
  }
  return out;
}

/** Revoking is permanent and keeps the row. */
export async function revokeConnectorKey(id: string, userId: string | null): Promise<boolean> {
  const rows = await db()`UPDATE worker_connector_keys SET revoked_at = now() WHERE id = ${id} AND revoked_at IS NULL RETURNING id, worker_id`;
  const row = rows[0];
  if (row) await audit({ userId, workerId: String(row.worker_id), action: "connector_key.revoked", target: id });
  return Boolean(row);
}

/** When a worker is revoked its connector keys die with it. Returns how many were live. */
export async function revokeAllConnectorKeys(workerId: string, userId: string | null): Promise<number> {
  const rows = await db()`UPDATE worker_connector_keys SET revoked_at = now() WHERE worker_id = ${workerId} AND revoked_at IS NULL RETURNING id`;
  if (rows.length > 0) await audit({ userId, workerId, action: "connector_key.revoked_all", target: workerId, detail: { keys: rows.length } });
  return rows.length;
}

/** True when a live key of this worker was used in the last 14 days: its tasks then say the tools exist. */
export async function connectorRecentlyUsed(workerId: string): Promise<boolean> {
  const [r] = await db()`
    SELECT 1 AS yes FROM worker_connector_keys
    WHERE worker_id = ${workerId} AND revoked_at IS NULL AND last_used_at > now() - make_interval(days => ${CONNECTOR_RECENT_DAYS}) LIMIT 1
  `;
  return Boolean(r);
}

// ---------------------------------------------------------------------------------------------------------------
// Authentication

export interface ConnectorWorker {
  keyId: string;
  keyLabel: string;
  workerId: string;
  name: string;
  status: string;
  version: string | null;
  mode: string | null;
  capabilities: string[];
  jobTypes: string[];
}

/** The 401: one constant body for every case. */
export function connectorUnauthorized(): Response {
  return Response.json(CONNECTOR_UNAUTHENTICATED_BODY, { status: 401, headers: noStore });
}

/**
 * Checks the bearer key. Fails closed. A missing, malformed, unknown or revoked key is the same 401; a live key of a
 * revoked worker is a 403. A key that passes gets its last_used_at updated, which is what proves the connector works.
 */
export async function authenticateConnector(req: Request): Promise<{ ok: true; worker: ConnectorWorker } | { ok: false; response: Response }> {
  const key = connectorKeyFromHeader(req.headers.get("authorization"));
  if (!key) return { ok: false, response: connectorUnauthorized() };
  const sql = db();
  const [row] = await sql`
    SELECT k.id AS key_id, k.label, k.revoked_at, w.id AS worker_id, w.name, w.status, w.version, w.mode, w.capabilities, w.job_types
    FROM worker_connector_keys k JOIN workers w ON w.id = k.worker_id
    WHERE k.key_hash = ${hashConnectorKey(key)}
  `;
  const access = decideKeyAccess(row ? { keyRevoked: row.revoked_at !== null, workerStatus: String(row.status) } : null);
  if (!access.ok || !row) {
    if (access.ok || access.status === 401) return { ok: false, response: connectorUnauthorized() };
    return { ok: false, response: Response.json({ ok: false, error: access.error }, { status: access.status, headers: noStore }) };
  }
  await sql`UPDATE worker_connector_keys SET last_used_at = now() WHERE id = ${row.key_id}`;
  const list = (v: unknown) => (Array.isArray(v) ? (v as unknown[]).map(String) : []);
  return {
    ok: true,
    worker: {
      keyId: String(row.key_id),
      keyLabel: String(row.label),
      workerId: String(row.worker_id),
      name: String(row.name),
      status: String(row.status),
      version: typeof row.version === "string" ? row.version : null,
      mode: typeof row.mode === "string" ? row.mode : null,
      capabilities: list(row.capabilities),
      jobTypes: list(row.job_types),
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// This worker's jobs

/**
 * The agent-task jobs this worker is running now (jobs.worker_id and status running), with their codes. Never another
 * worker's. Only agent-task, the one type the per-job bridge serves (shouldIssueBridge), so the connector reaches no more.
 */
async function runningJobs(workerId: string): Promise<Array<RunningJob & { locked: boolean; startedAt: string | null }>> {
  const rows = await db()`
    SELECT j.id, j.type, j.worker_locked, j.started_at, j.payload->>'stage' AS stage, mt.code AS task_code, pr.code AS run_code
    FROM jobs j
    LEFT JOIN muse_tasks mt ON mt.current_job_id = j.id
    LEFT JOIN pipeline_runs pr ON pr.id::text = j.payload->>'runId'
    WHERE j.worker_id = ${workerId} AND j.status = 'running' AND j.type = 'agent-task'
    ORDER BY j.started_at DESC NULLS LAST
    LIMIT ${CONNECTOR_LIMITS.listMax}
  `;
  return rows.map((r) => ({
    id: String(r.id),
    type: String(r.type),
    stage: typeof r.stage === "string" ? r.stage : null,
    taskCode: typeof r.task_code === "string" ? r.task_code : null,
    runCode: typeof r.run_code === "string" ? r.run_code : null,
    locked: Boolean(r.worker_locked),
    startedAt: r.started_at ? new Date(r.started_at as string | Date).toISOString() : null,
  }));
}

/**
 * This worker's agent-task jobs of the recent window (30 days, 50 jobs), running ones first and then newest first. Only
 * jobs.worker_id = this worker; a queued job has no worker yet and is left out. This list is the only thing the owned
 * reads (tier 1) can reach, so another worker's job is never in it.
 */
async function ownedJobs(workerId: string): Promise<Array<OwnedJob & { startedAt: string | null }>> {
  const rows = await db()`
    SELECT j.id, j.type, j.status, j.started_at, j.payload->>'stage' AS stage,
           COALESCE(mt.code, j.payload->>'facadeTaskCode') AS task_code, pr.code AS run_code
    FROM jobs j
    LEFT JOIN muse_tasks mt ON mt.current_job_id = j.id
    LEFT JOIN pipeline_runs pr ON pr.id::text = j.payload->>'runId'
    WHERE j.worker_id = ${workerId} AND j.type = 'agent-task' AND j.status <> 'queued'
      AND COALESCE(j.started_at, j.created_at) > now() - make_interval(days => ${CONNECTOR_RECENT_JOBS.days})
    ORDER BY (j.status = 'running') DESC, COALESCE(j.started_at, j.created_at) DESC
    LIMIT ${CONNECTOR_RECENT_JOBS.jobs}
  `;
  return rows.map((r) => ({
    id: String(r.id),
    type: String(r.type),
    status: String(r.status),
    running: String(r.status) === "running",
    stage: typeof r.stage === "string" ? r.stage : null,
    taskCode: typeof r.task_code === "string" && /^MU-\d+$/.test(r.task_code) ? r.task_code : null,
    runCode: typeof r.run_code === "string" ? r.run_code : null,
    startedAt: r.started_at ? new Date(r.started_at as string | Date).toISOString() : null,
  }));
}

/**
 * The BridgeJob of a job of this worker, so the shared tool layer can serve it. `running: true` (tier 3) needs the job to
 * be running now; `false` (tier 1 reads) accepts any agent-task job of this worker. Null when it is not this worker's.
 */
async function bridgeJobOf(workerId: string, jobId: string, running: boolean): Promise<BridgeJob | null> {
  const [row] = await db()`SELECT id, worker_id, payload, cancel_requested FROM jobs WHERE id = ${jobId} AND worker_id = ${workerId} AND type = 'agent-task' AND (${running} = false OR status = 'running')`;
  if (!row) return null;
  const payload = asRecord(row.payload);
  return { id: String(row.id), workerId, payload, runId: runScope(payload), cancelRequested: Boolean(row.cancel_requested) };
}

/** No job at all: what a skill read uses when no task is in scope, so nothing is recorded or pinned on any job. */
const NO_JOB = "00000000-0000-0000-0000-000000000000";

const candidateLine = (c: RunningJob | Candidate) => ({ jobId: "jobId" in c ? c.jobId : c.id, task: c.taskCode, run: c.runCode, stage: c.stage });

// ---------------------------------------------------------------------------------------------------------------
// Tools

/** whoami and GET /api/connector/me: who this key is, whether the worker is ready, what it is doing. */
export async function connectorMe(w: ConnectorWorker): Promise<Record<string, unknown>> {
  const [readiness, tasks] = await Promise.all([listWorkerReadiness().then((all) => all.find((r) => r.id === w.workerId) ?? null), runningJobs(w.workerId)]);
  return {
    ok: true,
    worker: { id: w.workerId, name: w.name, status: w.status, version: w.version, mode: w.mode, capabilities: w.capabilities, jobTypes: w.jobTypes },
    key: { id: w.keyId, label: w.keyLabel },
    readiness: readiness ? { state: readiness.badge.state, line: readinessLine(readiness.badge), reasons: readiness.badge.reasons.slice(0, 5) } : { state: "unknown", line: "no readiness known", reasons: [] },
    tasks: tasks.map((t) => ({ ...candidateLine(t), type: t.type, startedAt: t.startedAt, locked: t.locked })),
    access: accessModel(tasks.length),
    serverTime: new Date().toISOString(),
  };
}

async function getTask(job: BridgeJob): Promise<ConnectorResult> {
  const [row] = await db()`
    SELECT j.type, j.status, j.started_at, j.lease_expires_at, mt.code AS task_code, mt.type AS task_type, mt.objective, mt.deadline_at, pr.code AS run_code
    FROM jobs j
    LEFT JOIN muse_tasks mt ON mt.current_job_id = j.id
    LEFT JOIN pipeline_runs pr ON pr.id::text = j.payload->>'runId'
    WHERE j.id = ${job.id}
  `;
  if (!row) return { status: 404, body: { ok: false, error: "No such task" } };
  const num = Number(job.payload.timeoutSec);
  return {
    status: 200,
    body: {
      ok: true,
      task: {
        jobId: job.id,
        code: (row.task_code as string | null) ?? null,
        run: (row.run_code as string | null) ?? null,
        jobType: String(row.type),
        taskType: (row.task_type as string | null) ?? null,
        status: String(row.status),
        stage: typeof job.payload.stage === "string" ? job.payload.stage : null,
        museStage: typeof job.payload.museStage === "string" ? job.payload.museStage : null,
        objective: typeof row.objective === "string" ? row.objective.slice(0, 2000) : null,
        timeoutSec: Number.isFinite(num) && num > 0 ? num : null,
        deadlineAt: row.deadline_at ? new Date(row.deadline_at as string | Date).toISOString() : null,
        cancelRequested: job.cancelRequested,
        note: "The task text itself is in TASK.md in your task folder. This is only the portal's record of it.",
      },
    },
  };
}

async function getArtifact(job: BridgeJob, args: Record<string, unknown>): Promise<ConnectorResult> {
  const id = typeof args.artifact_id === "string" ? args.artifact_id.trim().toLowerCase() : "";
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) return { status: 422, body: { ok: false, error: "artifact_id must be an artifact id from list_artifacts" } };
  const found = await bridgeArtifactFile(job, id);
  if (!found.ok) return { status: found.status, body: { ok: false, error: found.error } };
  const f = found.file;
  if (f.bytes > CONNECTOR_LIMITS.artifactBytes) return { status: 413, body: { ok: false, error: `That file is ${Math.ceil(f.bytes / 1024)} KB. The connector hands out files up to ${CONNECTOR_LIMITS.artifactBytes / 1024} KB; it stays in the portal.` } };
  const { stream } = await openStored(f.storage_path);
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(Buffer.from(c as Uint8Array));
  const buf = Buffer.concat(chunks);
  const textual = /^(text\/|application\/json)/i.test(f.content_type);
  return { status: 200, body: { ok: true, artifact: { id, contentType: f.content_type, bytes: f.bytes, sha256: f.sha256, encoding: textual ? "utf8" : "base64", content: textual ? buf.toString("utf8") : buf.toString("base64") } } };
}

async function getWorkspace(job: BridgeJob, args: Record<string, unknown>): Promise<ConnectorResult> {
  const stage = typeof args.stage === "string" && args.stage.trim() ? args.stage.trim().slice(0, 40) : undefined;
  const facade = facadeTaskScope(job.payload);
  const ws = job.runId ? await latestRunWorkspace(job.runId, stage) : facade ? await taskWorkspaceOfLastFinished(facade) : null;
  if (!ws) return { status: 404, body: { ok: false, error: "No workspace was kept for this task's run yet." } };
  return { status: 200, body: { ok: true, workspace: { artifactId: ws.artifactId, sha256: ws.sha256, attempt: ws.attempt, files: ws.files, bytes: ws.bytes, createdAt: ws.createdAt instanceof Date ? ws.createdAt.toISOString() : ws.createdAt }, note: "Fetch it with get_artifact (artifact_id)." } };
}

/** Calls this key and worker made, from the audit log: the caps are counted from what is already recorded. */
async function recentCalls(w: ConnectorWorker): Promise<{ keyCallsLastMinute: number; workerCallsLastHour: number }> {
  const [r] = await db()`
    SELECT count(*) FILTER (WHERE detail->>'keyId' = ${w.keyId} AND created_at > now() - interval '1 minute')::int AS key_min,
           count(*)::int AS worker_hour
    FROM audit_log WHERE worker_id = ${w.workerId} AND action LIKE 'connector.call.%' AND created_at > now() - interval '1 hour'
  `;
  return { keyCallsLastMinute: Number(r?.key_min ?? 0), workerCallsLastHour: Number(r?.worker_hour ?? 0) };
}

const refuse = (status: number, error: string, extra: Record<string, unknown> = {}): ConnectorResult => ({ status, body: { ok: false, error, ...extra } });

/**
 * One tool call for the authenticated worker: capability, school-data guard, caps, scope, then the work. The same
 * function answers the MCP door and the REST twin, so they cannot differ.
 */
export async function runConnectorTool(w: ConnectorWorker, name: string, rawArgs: unknown): Promise<ConnectorResult> {
  const tool = connectorTool(name);
  if (!tool) return refuse(404, "Unknown tool. GET /api/connector/openapi.json lists them.");
  const cap = decideToolCapability(tool, w.capabilities);
  if (!cap.ok) return refuse(cap.status, cap.error);
  const issue = connectorSchoolIssue(rawArgs);
  if (issue) return refuse(422, issue);
  const rate = decideConnectorRate(await recentCalls(w));
  if (!rate.ok) return refuse(rate.status, rate.error, { code: "rate_limited" });

  const { task, rest } = splitTask(rawArgs);
  let result: ConnectorResult;
  let jobId: string | null = null;
  const extra: Record<string, unknown> = {};
  const withScope = (r: ConnectorResult, scope: Record<string, unknown>): ConnectorResult => (r.status === 200 ? { ...r, body: { ...r.body, scope } } : r);

  if (name === "whoami") {
    result = { status: 200, body: await connectorMe(w) };
  } else if (name === "list_tasks") {
    const jobs = await ownedJobs(w.workerId);
    result = {
      status: 200,
      body: {
        ok: true,
        tasks: jobs.map((t) => ({ ...candidateLine(t), type: t.type, status: t.status, running: t.running, startedAt: t.startedAt })),
        note: jobs.some((t) => t.running)
          ? "Running tasks come first. The others are this worker's recent tasks (last 30 days); read tools take them as the task parameter."
          : jobs.length === 0
            ? "This worker has no task in the last 30 days. Tasks reach it only by its own polling."
            : "No task is running on this worker. These are its recent tasks, newest first; read tools use the first one when you give no task parameter.",
      },
    };
  } else if (name === "hermes_answer") {
    result = await hermesAnswerForWorker(w.workerId, rest);
    if (typeof rest.ticket === "string") extra.ticket = rest.ticket.slice(0, 20);
  } else if (tool.access === "owned" && tool.bridge?.startsWith("hermes-")) {
    // Skills (tier 1, shared library): readable with no task. A pin is recorded only when a running task is in scope.
    const running = await runningJobs(w.workerId);
    const named = typeof task === "string" ? task.trim() !== "" : task !== undefined && task !== null;
    const scope = named ? decideScope(task, running) : running.length === 1 ? ({ ok: true, jobId: (running[0] as RunningJob).id } as const) : null;
    if (scope && !scope.ok) {
      result = refuse(scope.status, scope.error, scope.candidates ? { candidates: scope.candidates.map(candidateLine) } : {});
    } else {
      const job = scope ? await bridgeJobOf(w.workerId, scope.jobId, true) : null;
      if (job) {
        jobId = job.id;
        result = await runBridgeTool(job, tool.bridge, rest);
      } else {
        extra.detached = true;
        result = await runHermesSkillTool({ id: NO_JOB, workerId: w.workerId, payload: {}, runId: null, cancelRequested: false }, tool.bridge as HermesSkillTool, rest, { detached: true });
      }
    }
  } else if (tool.access === "owned") {
    // Tier 1 reads about this worker's own data: the running task, or its latest. Never another worker's.
    const scope = decideOwnedScope(task, await ownedJobs(w.workerId));
    if (!scope.ok) {
      result = refuse(scope.status, scope.error, scope.candidates ? { candidates: scope.candidates.map(candidateLine) } : {});
    } else {
      jobId = scope.jobId;
      const job = await bridgeJobOf(w.workerId, scope.jobId, false);
      if (!job) result = refuse(404, "No task of this worker matches that. Use list_tasks to see them.");
      else {
        const done = name === "get_task" ? await getTask(job) : name === "get_artifact" ? await getArtifact(job, rest) : name === "get_workspace" ? await getWorkspace(job, rest) : tool.bridge ? await runBridgeTool(job, tool.bridge, rest) : refuse(500, "Tool is not wired");
        result = withScope(done, { jobId: scope.jobId, running: scope.running, selected: scope.how });
      }
    }
  } else if (name === "hermes_ask" && (await runningJobs(w.workerId)).length === 0) {
    // Tier 2: a read-only question with no running task. Built so that Hermes is given only this worker's own data.
    extra.tier = 2;
    extra.mode = "read_only";
    const question = typeof rest.question === "string" ? rest.question : "";
    extra.questionChars = question.length;
    const context = rest.context;
    if (typeof context === "string" ? context.trim() !== "" : context !== undefined && context !== null) {
      result = await refuseReadOnly({ workerId: w.workerId, keyId: w.keyId, question, code: "context_not_allowed", error: "Outside a running task a question carries no context: the portal builds it from this worker's own recent work. Leave context out." });
      extra.code = "context_not_allowed";
    } else {
      const jobs = await ownedJobs(w.workerId);
      const others = (await db()`SELECT id, name FROM workers WHERE id <> ${w.workerId} LIMIT 500`).map((r) => ({ id: String(r.id), name: String(r.name) }));
      const verdict = classifyReadOnlyQuestion(question, { own: { id: w.workerId, name: w.name }, others, ownJobIds: jobs.map((j) => j.id) });
      const focus = verdict.ok ? decideOwnedScope(task, jobs) : null;
      if (!verdict.ok) {
        extra.code = verdict.code;
        result = await refuseReadOnly({ workerId: w.workerId, keyId: w.keyId, question, code: verdict.code, error: verdict.error });
      } else if (focus && !focus.ok && (typeof task === "string" ? task.trim() !== "" : task !== undefined && task !== null)) {
        result = refuse(focus.status, focus.error, focus.candidates ? { candidates: focus.candidates.map(candidateLine) } : {});
      } else {
        const focusId = focus && focus.ok ? focus.jobId : jobs[0]?.id ?? null;
        result = await askReadOnly({ workerId: w.workerId, workerName: w.name, keyId: w.keyId, question, buildPack: () => gatherContextPack({ workerId: w.workerId, name: w.name }, jobs.map((j) => j.id), focusId) });
        if (typeof result.body.ticket === "string") extra.ticket = result.body.ticket;
        if (typeof result.body.code === "string") extra.code = result.body.code;
      }
    }
  } else {
    // Tier 3 (and hermes_ask with a task running): needs a task running on this worker now.
    const scope = decideScope(task, await runningJobs(w.workerId));
    if (!scope.ok) {
      result = refuse(scope.status, scope.status === 409 ? needsRunningTaskMessage(name) : scope.error, scope.candidates ? { candidates: scope.candidates.map(candidateLine) } : {});
    } else {
      jobId = scope.jobId;
      const job = await bridgeJobOf(w.workerId, scope.jobId, true);
      if (!job) {
        // It stopped running between the list and now.
        result = refuse(409, "That task is no longer running on this worker.");
      } else if (tool.bridge) {
        if (name === "hermes_ask") extra.mode = "task";
        result = await runBridgeTool(job, tool.bridge, rest);
      } else result = refuse(500, "Tool is not wired");
    }
  }
  // Every call is audited with the worker and the key id, never the key. Arguments are not copied (they may be long).
  // The work is already done at this point, so a failing audit write must not turn it into a 500: log without secrets.
  try {
    await audit({ workerId: w.workerId, action: `connector.call.${name}`, target: jobId, detail: { keyId: w.keyId, tier: tool.access, status: result.status, ...extra } });
  } catch (err) {
    console.error("connector audit failed", name, err instanceof Error ? err.message : String(err));
  }
  return result;
}

/**
 * Reads a request body under the size cap. Returns the text, or the HTTP answer to send. The stream is read chunk by
 * chunk and stopped as soon as the cap is passed, so a chunked body without content-length is never buffered whole.
 * The status of a refusal is the one decideBodySize decides.
 */
export async function readConnectorBody(req: Request): Promise<{ ok: true; text: string } | { ok: false; response: Response }> {
  const tooBig = (d: { error: string; status: number }) => ({ ok: false as const, response: Response.json({ ok: false, error: d.error }, { status: d.status, headers: noStore }) });
  const declared = Number(req.headers.get("content-length") ?? "0");
  const early = decideBodySize(declared, 0);
  if (!early.ok) return tooBig(early);
  if (!req.body) return { ok: true, text: "" };
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    const size = decideBodySize(declared, total);
    if (!size.ok) {
      await reader.cancel().catch(() => undefined);
      return tooBig(size);
    }
    chunks.push(value);
  }
  return { ok: true, text: Buffer.concat(chunks).toString("utf8") };
}
