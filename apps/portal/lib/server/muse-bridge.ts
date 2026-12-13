import "server-only";
import { db } from "./db.ts";
import { audit } from "./audit.ts";
import { addJobEvent } from "./jobs.ts";
import { runHermesSkillTool } from "./hermes-skills-gateway.ts";
import { runHermesAskTool } from "./hermes-ask.ts";
import { STAGE_ORDER } from "./runs.ts";
import { contentTypeFor } from "./storage.ts";
import {
  artifactLine,
  blockerEventMessage,
  bridgeLifetimeSec,
  bridgeTokenFromHeader,
  canWrite,
  decideBridgeAccess,
  hashBridgeToken,
  isBridgeTool,
  mayFetchArtifact,
  newBridgeToken,
  parseBlockerArgs,
  parseProgressArgs,
  progressEvent,
  facadeTaskScope,
  runScope,
  shapeRunSnapshot,
  BRIDGE_WRITE_TOOLS,
  type ArtifactFacts,
  type BridgeTool,
} from "../studio/muse-bridge.ts";
import { isHermesSkillTool } from "../studio/hermes-skills-gateway.ts";
import { isHermesAskTool } from "../studio/hermes-ask.ts";

/**
 * The database side of the Muse studio bridge (the rules and their tests are in studio/muse-bridge.ts, the whole
 * picture in docs/muse-bridge.md). Every query here is scoped by the job the token belongs to and by the run that job's
 * payload names, never by an id the caller sends, so one task cannot read another task's run.
 */

export interface BridgeJob {
  id: string;
  workerId: string | null;
  payload: Record<string, unknown>;
  runId: string | null;
  cancelRequested: boolean;
}

const asRecord = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** Makes the token for a job a worker just claimed. The secret is returned here and never again: only its hash is stored. */
export async function issueBridgeToken(jobId: string, payload: Record<string, unknown>): Promise<string | null> {
  const token = newBridgeToken();
  const rows = await db()`
    UPDATE jobs SET bridge_token_hash = ${hashBridgeToken(token)},
      bridge_expires_at = now() + make_interval(secs => ${bridgeLifetimeSec(payload)}), bridge_calls = 0
    WHERE id = ${jobId} AND status = 'running' AND type = 'agent-task'
    RETURNING id
  `;
  return rows[0] ? token : null;
}

/** The 401 for no usable token. One body for every case, so a caller learns nothing about which tokens exist. */
function unauthorized(): Response {
  return Response.json({ ok: false, error: "Bridge token is not valid" }, { status: 401, headers: { "cache-control": "no-store" } });
}

/** Checks the bearer token, counts the call, and says which job it belongs to. Fails closed. */
export async function authenticateBridge(req: Request): Promise<{ ok: true; job: BridgeJob } | { ok: false; response: Response }> {
  const token = bridgeTokenFromHeader(req.headers.get("authorization"));
  if (!token) return { ok: false, response: unauthorized() };
  const [row] = await db()`
    UPDATE jobs SET bridge_calls = bridge_calls + 1
    WHERE bridge_token_hash = ${hashBridgeToken(token)}
    RETURNING id, status, worker_id, payload, bridge_expires_at, bridge_calls, cancel_requested
  `;
  const access = decideBridgeAccess(
    row ? { status: String(row.status), expiresAt: row.bridge_expires_at ? new Date(row.bridge_expires_at as string | Date) : null, cancelRequested: Boolean(row.cancel_requested), calls: Number(row.bridge_calls) } : null,
    new Date(),
  );
  if (!access.ok || !row) {
    const status = access.ok ? 401 : access.status;
    return { ok: false, response: Response.json({ ok: false, error: access.ok ? "Bridge token is not valid" : access.error }, { status, headers: { "cache-control": "no-store" } }) };
  }
  const payload = asRecord(row.payload);
  return { ok: true, job: { id: String(row.id), workerId: (row.worker_id as string | null) ?? null, payload, runId: runScope(payload), cancelRequested: Boolean(row.cancel_requested) } };
}

async function auditCall(job: BridgeJob, tool: string, detail: Record<string, unknown> = {}) {
  await audit({ workerId: job.workerId, action: `muse_bridge.${tool}`, target: job.id, detail: { runId: job.runId, ...detail } });
}

/**
 * The artifacts of the job's own run, plus the job's own. Newest first. The files of Muse facade tasks on the run (an
 * outside agent's review or research, docs/agent-mcp.md) are not the run's: only the facade task itself sees its own,
 * from every attempt of that task (run workspace, worker 0.25.0), so a reply can list and fetch what it made before.
 */
async function runArtifacts(job: BridgeJob, onlyId?: string): Promise<ArtifactFacts[]> {
  const runText = job.runId ?? "";
  const taskText = facadeTaskScope(job.payload);
  const rows = await db()`
    SELECT a.id, a.name, a.content_type, a.bytes, a.sha256, a.job_id, a.created_at
    FROM artifacts a
    WHERE (a.job_id = ${job.id}
      OR (${taskText} <> '' AND a.job_id IN (
        SELECT j.id FROM jobs j WHERE j.type = 'agent-task' AND j.payload->>'museStage' = 'facade' AND j.payload->>'facadeTaskId' = ${taskText}))
      OR (${runText} <> '' AND (
        a.job_id IN (SELECT j.id FROM jobs j WHERE j.payload->>'runId' = ${runText} AND COALESCE(j.payload->>'museStage', '') <> 'facade')
        OR a.job_id IN (SELECT w.job_id FROM work_orders w WHERE w.run_id::text = ${runText} AND w.job_id IS NOT NULL)
      )))
      AND (${onlyId ?? null}::uuid IS NULL OR a.id = ${onlyId ?? null}::uuid)
    ORDER BY a.created_at DESC
    LIMIT 60
  `;
  return rows.map((r) => ({
    id: String(r.id),
    name: String(r.name),
    contentType: String(r.content_type),
    bytes: Number(r.bytes),
    sha256: String(r.sha256),
    jobId: String(r.job_id),
    createdAt: r.created_at as Date,
  }));
}

async function jobEvents(jobId: string) {
  const rows = await db()`SELECT level, message, created_at FROM (SELECT level, message, created_at, id FROM job_events WHERE job_id = ${jobId} ORDER BY id DESC LIMIT 60) t ORDER BY id`;
  return rows.map((r) => ({ level: String(r.level), message: String(r.message), createdAt: r.created_at as Date }));
}

/** get-run: the snapshot of the run this task belongs to. Read only. */
export async function bridgeGetRun(job: BridgeJob): Promise<Record<string, unknown>> {
  await auditCall(job, "get-run");
  const jobFacts = { id: job.id, stage: typeof job.payload.stage === "string" ? job.payload.stage : null, museStage: typeof job.payload.museStage === "string" ? job.payload.museStage : null };
  const events = await jobEvents(job.id);
  if (!job.runId) return shapeRunSnapshot({ job: jobFacts, run: null, stages: [], reviews: [], gates: [], artifacts: await runArtifacts(job), events });
  const sql = db();
  const [run] = await sql`SELECT id, code, topic, state, config, created_at FROM pipeline_runs WHERE id = ${job.runId}`;
  if (!run) return shapeRunSnapshot({ job: jobFacts, run: null, stages: [], reviews: [], gates: [], artifacts: await runArtifacts(job), events });
  const stageRows = await sql`SELECT DISTINCT ON (stage) stage, state, attempt, error, output FROM pipeline_stages WHERE run_id = ${job.runId} ORDER BY stage, attempt DESC`;
  const reviewRows = await sql`SELECT stage, kind, state, note FROM review_items WHERE run_id = ${job.runId} ORDER BY created_at DESC LIMIT 20`;
  const gateRows = await sql`SELECT DISTINCT ON (gate) gate, passed, score FROM qc_reports WHERE run_id = ${job.runId} ORDER BY gate, created_at DESC`;
  const order = (s: string) => {
    const i = STAGE_ORDER.indexOf(s);
    return i < 0 ? 99 : i;
  };
  return shapeRunSnapshot({
    job: jobFacts,
    run: { id: String(run.id), code: (run.code as string | null) ?? null, topic: String(run.topic ?? ""), state: String(run.state), config: asRecord(run.config), createdAt: run.created_at as Date },
    stages: stageRows
      .map((s) => ({ stage: String(s.stage), state: String(s.state), attempt: Number(s.attempt), error: (s.error as string | null) ?? null, output: asRecord(s.output) }))
      .sort((a, b) => order(a.stage) - order(b.stage)),
    reviews: reviewRows.map((r) => ({ stage: String(r.stage), kind: String(r.kind), state: String(r.state), note: String(r.note ?? "") })),
    gates: gateRows.map((g) => ({ gate: String(g.gate), passed: Boolean(g.passed), score: g.score === null ? null : Number(g.score) })),
    artifacts: await runArtifacts(job),
    events,
  });
}

export async function bridgeListArtifacts(job: BridgeJob): Promise<Record<string, unknown>> {
  await auditCall(job, "list-artifacts");
  return { artifacts: (await runArtifacts(job)).map(artifactLine) };
}

/** The artifact the token may fetch, in the form serveStored takes; or why not. Another run's file is a plain 404. */
export async function bridgeArtifactFile(job: BridgeJob, artifactId: string): Promise<{ ok: true; file: { storage_path: string; content_type: string; bytes: number; sha256: string } } | { ok: false; status: 404 | 413; error: string }> {
  const [found] = await runArtifacts(job, artifactId);
  if (!found) return { ok: false, status: 404, error: "No such artifact in this task's run" };
  const may = mayFetchArtifact(found);
  if (!may.ok) return { ok: false, status: 413, error: may.error };
  const [row] = await db()`SELECT storage_path FROM artifacts WHERE id = ${artifactId}`;
  if (!row) return { ok: false, status: 404, error: "No such artifact in this task's run" };
  await auditCall(job, "get-artifact", { artifactId, name: found.name });
  return { ok: true, file: { storage_path: String(row.storage_path), content_type: contentTypeFor(found.name, found.contentType), bytes: found.bytes, sha256: found.sha256 } };
}

/** progress: a step note, now. The job's progress and message move and the timeline gets an event. */
export async function bridgeProgress(job: BridgeJob, args: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const parsed = parseProgressArgs(args);
  if (!parsed.ok) return { status: 422, body: { ok: false, error: parsed.error } };
  const ev = progressEvent(parsed.value);
  await db()`UPDATE jobs SET progress = ${ev.fraction}::real, message = ${ev.message.slice(0, 500)} WHERE id = ${job.id} AND status = 'running'`;
  await addJobEvent(job.id, "info", ev.message);
  await auditCall(job, "progress", { step: parsed.value.step, of: parsed.value.of });
  return { status: 200, body: { ok: true, recorded: ev.message } };
}

/** blocker: flags what is in the way. The task keeps running; FAILED.json is how it gives up. */
export async function bridgeBlocker(job: BridgeJob, args: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const parsed = parseBlockerArgs(args);
  if (!parsed.ok) return { status: 422, body: { ok: false, error: parsed.error } };
  await addJobEvent(job.id, "warn", blockerEventMessage(parsed.value));
  await auditCall(job, "blocker", { code: parsed.value.code });
  return { status: 200, body: { ok: true, recorded: `blocker ${parsed.value.code}`, note: "The task keeps running. If you cannot finish, write out/FAILED.json with the reason." } };
}

/** The one dispatcher behind POST /api/bridge/call. The allowlist is checked here, not only in the CLI. */
export async function runBridgeTool(job: BridgeJob, tool: unknown, args: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  // The skill tools (Phase 3) are a separate list: BRIDGE_TOOLS stays the four of Phase 1. They answer for their own access, rate and cancel rules.
  if (isHermesSkillTool(tool)) return runHermesSkillTool(job, tool, args);
  // Asking Hermes (worker 0.26.0) is a third list with its own access, rate and cancel rules (server/hermes-ask.ts).
  if (isHermesAskTool(tool)) return runHermesAskTool(job, tool, args);
  if (!isBridgeTool(tool)) return { status: 404, body: { ok: false, error: "Unknown tool. Use get-run, list-artifacts, progress or blocker here (files come from GET /api/bridge/artifacts/<id>). The skill tools are hermes-search-skills, hermes-get-skill, hermes-list-skill-versions and hermes-report-skill-issue. Asking Hermes is hermes-ask and hermes-answer." } };
  const name: BridgeTool = tool;
  if ((BRIDGE_WRITE_TOOLS as readonly string[]).includes(name) && !canWrite({ cancelRequested: job.cancelRequested })) {
    return { status: 409, body: { ok: false, error: "This task was asked to cancel. Stop work and leave out/ as it is." } };
  }
  if (name === "get-run") return { status: 200, body: { ok: true, ...(await bridgeGetRun(job)) } };
  if (name === "list-artifacts") return { status: 200, body: { ok: true, ...(await bridgeListArtifacts(job)) } };
  if (name === "progress") return bridgeProgress(job, args);
  return bridgeBlocker(job, args);
}
