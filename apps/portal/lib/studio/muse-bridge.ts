/**
 * The Muse studio bridge, pure part (no database, no request). docs/muse-bridge.md has the whole picture.
 *
 * While a Muse agent works on an agent-task, it may look at the run the task belongs to, say how far it is, and flag a
 * blocker. It does that through `tools/venstudio` in the task folder, which calls the portal with a bridge token. The
 * token is not the worker's token and not an agent key (apps/portal/lib/studio/agent-keys.ts): it is made at claim,
 * belongs to one job, is stored only as a hash, and stops working when the job stops running or its hour is up.
 *
 * This module holds every decision so each can be tested without a database: what the token looks like, whether a job
 * still accepts it, which tools exist, what the arguments must look like, how a run is cut down to a snapshot small
 * enough for an agent to read, and how a blocker is written so the run page can find it again.
 */
import { createHash, randomBytes } from "node:crypto";
import { versionBefore } from "./muse-task.ts";
import { artifactRole, type ArtifactRole } from "./run-workspace.ts";

/** Recognisable in a leaked log, and different from the agent key marker (vsk_) so one is never taken for the other. */
export const BRIDGE_TOKEN_PREFIX = "vsb_";
/** First worker that knows the bridge (writes bridge.json and tools/venstudio). */
export const BRIDGE_WORKER_VERSION = "0.22.0";
/** The token outlives the task's own wait by this long, so a late artifact fetch still works; then it is dead. */
export const BRIDGE_EXPIRY_MARGIN_SEC = 30 * 60;
/** Never longer than this, whatever the payload asks for (the longest task is a render, 4 h). */
export const BRIDGE_MAX_LIFETIME_SEC = 5 * 3600;
/** The default wait of a task, from the worker (2400 s). */
const DEFAULT_TASK_TIMEOUT_SEC = 2400;

export function bridgeSupported(workerVersion: string | null | undefined): boolean {
  return typeof workerVersion === "string" && /^\d+\.\d+\.\d+$/.test(workerVersion) && !versionBefore(workerVersion, BRIDGE_WORKER_VERSION);
}

/** A new token: the marker plus 32 random bytes as base64url (256 bits). */
export function newBridgeToken(): string {
  return BRIDGE_TOKEN_PREFIX + randomBytes(32).toString("base64url");
}

/** SHA-256 hex, the only form that is stored. The token is random, so a fast hash is enough. */
export function hashBridgeToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** The token in an `Authorization: Bearer` header, or null when it is not shaped like ours. */
export function bridgeTokenFromHeader(header: string | null | undefined): string | null {
  if (!header) return null;
  const m = /^[Bb][Ee][Aa][Rr][Ee][Rr]\s+(vsb_[A-Za-z0-9_-]{43})\s*$/.exec(header);
  return m ? (m[1] as string) : null;
}

/** How long a token lives: the task's own wait plus a margin, capped. Pure. */
export function bridgeLifetimeSec(payload: Record<string, unknown>): number {
  const t = Number(payload.timeoutSec);
  const wait = Number.isFinite(t) && t > 0 ? t : DEFAULT_TASK_TIMEOUT_SEC;
  return Math.min(BRIDGE_MAX_LIFETIME_SEC, Math.ceil(wait) + BRIDGE_EXPIRY_MARGIN_SEC);
}

/** Whether the portal makes a token for this claim: an agent-task handed to a worker that has the bridge. Pure. */
export function shouldIssueBridge(job: { type: string }, workerVersion: string | null | undefined): boolean {
  return job.type === "agent-task" && bridgeSupported(workerVersion);
}

export interface BridgeJobFacts {
  status: string;
  expiresAt: Date | null;
  cancelRequested: boolean;
  /** Calls made with this token so far, this one included. */
  calls: number;
}

export type BridgeAccess = { ok: true } | { ok: false; status: 401 | 409 | 429; error: string };

/**
 * Whether the job a token belongs to still accepts it. Unknown token and expired token answer the same 401. A job that
 * is no longer running (finished, failed, cancelled, superseded by a clone, back in the queue) answers 409 with the
 * reason, so the agent learns the task is over rather than that its token is wrong. A job that was asked to cancel
 * still reads (the agent may write down where it stopped) but the route refuses writes through `canWrite`.
 */
export function decideBridgeAccess(job: BridgeJobFacts | null, now: Date): BridgeAccess {
  if (!job || !job.expiresAt || job.expiresAt.getTime() <= now.getTime()) return { ok: false, status: 401, error: "Bridge token is not valid" };
  if (job.status !== "running") return { ok: false, status: 409, error: `This task is no longer running (${job.status}). Stop work and leave out/ as it is.` };
  if (job.calls > BRIDGE_LIMITS.callsPerJob) return { ok: false, status: 429, error: `This task made more than ${BRIDGE_LIMITS.callsPerJob} bridge calls. Work from what you have.` };
  return { ok: true };
}

/** Writes are refused once a cancel is asked for. Pure. */
export function canWrite(job: Pick<BridgeJobFacts, "cancelRequested">): boolean {
  return !job.cancelRequested;
}

// ---------------------------------------------------------------------------------------------------------------
// Tools

export const BRIDGE_TOOLS = ["get-run", "list-artifacts", "progress", "blocker"] as const;
export type BridgeTool = (typeof BRIDGE_TOOLS)[number];

/** Tools that change something. Everything else only reads. */
export const BRIDGE_WRITE_TOOLS: readonly BridgeTool[] = ["progress", "blocker"];

/** The server-side allowlist: a tool name that is not exactly one of ours is refused, whatever the CLI sent. */
export function isBridgeTool(v: unknown): v is BridgeTool {
  return typeof v === "string" && (BRIDGE_TOOLS as readonly string[]).includes(v);
}

export const BRIDGE_LIMITS = {
  noteChars: 200,
  messageChars: 500,
  codeChars: 40,
  maxSteps: 50,
  /** An artifact the agent may fetch. Bigger ones (a finished video) stay in the portal. */
  artifactBytes: 25 * 1024 * 1024,
  /** At most this many tool calls per job, so a loop cannot fill the audit log. */
  callsPerJob: 600,
} as const;

function oneLine(v: unknown, max: number): string {
  return typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max) : "";
}

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

export interface ProgressArgs {
  step: number;
  of: number;
  note: string;
}

/** `progress <step> <of> <note>`. The same limits as out/PROGRESS.json in the worker (step 0..of, of 1..50). Pure. */
export function parseProgressArgs(args: unknown): Parsed<ProgressArgs> {
  const a = typeof args === "object" && args !== null && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
  const step = Number(a.step);
  const of = Number(a.of);
  if (!Number.isInteger(of) || of < 1 || of > BRIDGE_LIMITS.maxSteps) return { ok: false, error: `of must be a whole number from 1 to ${BRIDGE_LIMITS.maxSteps}` };
  if (!Number.isInteger(step) || step < 0 || step > of) return { ok: false, error: "step must be a whole number from 0 to of" };
  const note = oneLine(a.note, BRIDGE_LIMITS.noteChars);
  if (!note) return { ok: false, error: "note is required: say in a few words what you are doing" };
  return { ok: true, value: { step, of, note } };
}

/** The text of a progress event, the same shape the worker writes for out/PROGRESS.json (agentProgressReport). */
export const PROGRESS_EVENT_PREFIX = "Muse agent: step ";

/** What the studio shows on the timeline and sets as the job's progress; same fractions as PROGRESS.json. Pure. */
export function progressEvent(p: ProgressArgs): { fraction: number; message: string } {
  return { fraction: Math.round((0.05 + 0.7 * (p.step / p.of)) * 1000) / 1000, message: `${PROGRESS_EVENT_PREFIX}${p.step} of ${p.of}: ${p.note}` };
}

export interface BlockerArgs {
  code: string;
  message: string;
}

const BLOCKER_CODE_RE = /^[a-z][a-z0-9_-]{1,39}$/;

/** `blocker <code> <message>`. The code is a short lowercase word (`brief-unclear`, `asset-missing`). Pure. */
export function parseBlockerArgs(args: unknown): Parsed<BlockerArgs> {
  const a = typeof args === "object" && args !== null && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
  const code = oneLine(a.code, BRIDGE_LIMITS.codeChars).toLowerCase();
  if (!BLOCKER_CODE_RE.test(code)) return { ok: false, error: "code must be a short lowercase word such as brief-unclear or asset-missing" };
  const message = oneLine(a.message, BRIDGE_LIMITS.messageChars);
  if (!message) return { ok: false, error: "message is required: say what is in the way" };
  return { ok: true, value: { code, message } };
}

/** The text of the job event a blocker leaves. The run and job pages find blockers by this shape (parseBlocker). */
export const BLOCKER_EVENT_PREFIX = "Blocker";

export function blockerEventMessage(b: BlockerArgs): string {
  return `${BLOCKER_EVENT_PREFIX} [${b.code}]: ${b.message}`;
}

/** Reads a job event message back into a blocker, or null when the event is something else. Pure. */
export function parseBlocker(message: string): BlockerArgs | null {
  const m = /^Blocker \[([a-z][a-z0-9_-]{1,39})\]: (.+)$/s.exec(message);
  return m ? { code: m[1] as string, message: (m[2] as string).slice(0, BRIDGE_LIMITS.messageChars) } : null;
}

/**
 * A blocker is "current" until the agent reports progress after it, or the job ends. Takes events oldest first.
 * Several blockers with the same code count once (the last one). Pure.
 */
export function currentBlockers(events: ReadonlyArray<{ message: string }>): BlockerArgs[] {
  const open = new Map<string, BlockerArgs>();
  for (const e of events) {
    const b = parseBlocker(e.message);
    if (b) {
      open.delete(b.code);
      open.set(b.code, b);
    } else if (e.message.startsWith(PROGRESS_EVENT_PREFIX)) {
      open.clear();
    }
  }
  return [...open.values()];
}

/** The run id a task belongs to, or null when it has none (the owner's test task says "test"). Pure. */
export function runScope(payload: Record<string, unknown>): string | null {
  const id = payload.runId;
  return typeof id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) ? id.toLowerCase() : null;
}

/**
 * The facade task a job belongs to (lower case), or "" when it is not a facade job: its artifacts of earlier attempts
 * are listed with its own. Pure.
 */
export function facadeTaskScope(payload: Record<string, unknown>): string {
  const id = payload.facadeTaskId;
  return payload.museStage === "facade" && typeof id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) ? id.toLowerCase() : "";
}

// ---------------------------------------------------------------------------------------------------------------
// Artifacts

export interface ArtifactFacts {
  id: string;
  name: string;
  contentType: string;
  bytes: number;
  sha256: string;
  jobId: string;
  createdAt?: Date | string | null;
}

/**
 * What an artifact line looks like to the agent. No storage path, no job id of another task beyond a short label.
 * `kind` is the file type (image, video, json...); `role` (0.25.0 portal) says what it is for: the workspace, the page,
 * a video, a still, result.json, or another file.
 */
export function artifactLine(a: ArtifactFacts): { id: string; name: string; kind: string; role: ArtifactRole; bytes: number; sha256: string; fetchable: boolean } {
  return {
    id: a.id,
    name: a.name.slice(0, 100),
    kind: artifactKind(a.contentType, a.name),
    role: artifactRole(a.name, a.contentType),
    bytes: a.bytes,
    sha256: a.sha256,
    fetchable: a.bytes <= BRIDGE_LIMITS.artifactBytes,
  };
}

export function artifactKind(contentType: string, name: string): string {
  const t = contentType.toLowerCase();
  if (t.startsWith("image/")) return "image";
  if (t.startsWith("video/")) return "video";
  if (t.startsWith("audio/")) return "audio";
  if (t === "application/json" || name.endsWith(".json")) return "json";
  if (t.startsWith("text/")) return "text";
  return "file";
}

/** Whether the agent may download this artifact: it is in the run's list (by the caller) and not too big. Pure. */
export function mayFetchArtifact(a: Pick<ArtifactFacts, "bytes">): { ok: true } | { ok: false; error: string } {
  return a.bytes <= BRIDGE_LIMITS.artifactBytes ? { ok: true } : { ok: false, error: `That file is ${Math.round(a.bytes / 1048576)} MB; the bridge hands out files up to ${BRIDGE_LIMITS.artifactBytes / 1048576} MB.` };
}

// ---------------------------------------------------------------------------------------------------------------
// Snapshot

export interface SnapshotInput {
  job: { id: string; stage: string | null; museStage: string | null };
  run: { id: string; code: string | null; topic: string; state: string; config: Record<string, unknown>; createdAt: Date | string | null } | null;
  stages: ReadonlyArray<{ stage: string; state: string; attempt: number; error: string | null; output: Record<string, unknown> }>;
  reviews: ReadonlyArray<{ stage: string; kind: string; state: string; note: string }>;
  gates: ReadonlyArray<{ gate: string; passed: boolean; score: number | null }>;
  artifacts: ReadonlyArray<ArtifactFacts>;
  /** This job's events, oldest first. */
  events: ReadonlyArray<{ level: string; message: string; createdAt: Date | string }>;
}

const SECRET_KEY_RE = /key|token|secret|password|authorization|cookie/i;

/** Scalars of the run's config, cut short; nested values are named, not copied. Keys that look like secrets are left out. Pure. */
export function summarizeConfig(config: Record<string, unknown>): Record<string, string | number | boolean | string[]> {
  const out: Record<string, string | number | boolean | string[]> = {};
  for (const [k, v] of Object.entries(config).slice(0, 40)) {
    if (SECRET_KEY_RE.test(k)) continue;
    if (typeof v === "string") out[k] = v.slice(0, 300);
    else if (typeof v === "number" || typeof v === "boolean") out[k] = v;
    else if (Array.isArray(v)) out[k] = v.filter((x): x is string => typeof x === "string").slice(0, 10).map((x) => x.slice(0, 80));
    else if (v && typeof v === "object") out[k] = `{${Object.keys(v as object).slice(0, 12).join(", ")}}`;
  }
  return out;
}

/** A short sentence about a stage from its row: the error when it failed, else a message the stage left. Pure. */
export function stageSummary(s: { state: string; error: string | null; output: Record<string, unknown> }): string {
  if (s.error) return oneLine(s.error, 200);
  for (const k of ["summary", "message", "note", "text"]) {
    const v = s.output[k];
    if (typeof v === "string" && v.trim()) return oneLine(v, 200);
  }
  return "";
}

const iso = (v: Date | string | null | undefined): string | null => (v instanceof Date ? v.toISOString() : typeof v === "string" ? v : null);

/**
 * The get-run answer. Small on purpose (an agent reads it whole): the brief and config in short, each stage with its
 * state and a sentence, the review and QC state, the artifact list, this job's recent events, and the blockers it has
 * flagged. Everything in it is data. With no run, it says so and still returns the job's own events. Pure.
 */
export function shapeRunSnapshot(i: SnapshotInput): Record<string, unknown> {
  const events = i.events.slice(-15).map((e) => ({ at: iso(e.createdAt), level: e.level, message: e.message.slice(0, 300) }));
  const blockers = currentBlockers(i.events);
  if (!i.run) {
    return { run: null, note: "This task does not belong to a run, so there is no run to read. Only this task's own events are shown.", task: { jobId: i.job.id, stage: i.job.stage }, blockers, events };
  }
  return {
    run: {
      id: i.run.id,
      code: i.run.code,
      topic: i.run.topic.slice(0, 300),
      state: i.run.state,
      createdAt: iso(i.run.createdAt),
      config: summarizeConfig(i.run.config),
    },
    task: { jobId: i.job.id, stage: i.job.stage, museStage: i.job.museStage },
    stages: i.stages.slice(0, 30).map((s) => ({ stage: s.stage, state: s.state, attempt: s.attempt, summary: stageSummary(s) })),
    reviews: i.reviews.slice(0, 20).map((r) => ({ stage: r.stage, kind: r.kind, state: r.state, note: r.note.slice(0, 200) })),
    qc: i.gates.slice(0, 20).map((g) => ({ gate: g.gate, passed: g.passed, score: g.score })),
    artifacts: i.artifacts.slice(0, 60).map(artifactLine),
    blockers,
    events,
  };
}
