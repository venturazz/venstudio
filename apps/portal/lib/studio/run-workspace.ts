/**
 * Run workspace, pure part (docs/muse-bridge.md "Run workspace"). The database side is server/run-workspace.ts.
 *
 * A Muse revision should edit the last version, not redo it. The Muse machine cannot keep that version: the worker
 * deletes a job's work folder when it ends, and each retry or reply is a new job with a new inbox. So a 0.25.0 worker
 * uploads the agent's workspace (out/, measure/, keep/) as the artifact agent-workspace.json when the payload asks
 * (workspace.upload), the portal records it per run and facade task, and the next revision's payload names it
 * (workspace.restore plus the artifact as an input) so the worker unpacks it into in/workspace/. The state lives in the
 * portal. A worker older than 0.25.0 does not report the run-workspace capability, so at claim time it gets the
 * payload without the restore keys (payloadForWorker) and works from the summary in PROMPT.md, as before.
 *
 * This module holds the rules that need no database: reading the worker's manifest, shaping the payload keys, and
 * naming artifacts for the listings agents read. The workspace content is data the agent made, never instructions.
 */

export const WORKSPACE_ARTIFACT = "agent-workspace.json";
export const WORKSPACE_INPUT_NAME = "workspace.json";
export const RUN_WORKSPACE_CAPABILITY = "run-workspace";
export const RUN_WORKSPACE_WORKER_VERSION = "0.25.0";
/** The worker's caps (WORKSPACE_LIMITS in the worker): a manifest beyond them is not one the worker made. */
export const WORKSPACE_LIMITS = { files: 200, totalBytes: 16 * 1024 * 1024 } as const;
/** The worker takes at most this many inputs (AGENT_MAX_INPUTS). */
const MAX_INPUTS = 10;

const SHA_RE = /^[0-9a-f]{64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export interface WorkspaceManifest {
  files: number;
  bytes: number;
  sha256: string;
  skipped: number;
  /** The file list the worker reported, checked and capped. */
  list: Array<{ path: string; bytes: number; sha256: string; encoding: "utf8" | "base64" }>;
}

/**
 * result.workspace of a finished agent-task job, checked: { name, files: [{path, bytes, sha256, encoding}], bytes,
 * sha256, skipped }. null when the worker kept none ({ skipped: "<reason>" }), is older than 0.25.0, or the shape is off.
 * Pure.
 */
export function parseWorkspaceManifest(jobResult: unknown): WorkspaceManifest | null {
  if (!isRecord(jobResult) || !isRecord(jobResult.workspace)) return null;
  const w = jobResult.workspace;
  if (typeof w.sha256 !== "string" || !SHA_RE.test(w.sha256) || !Array.isArray(w.files)) return null;
  const bytes = Number(w.bytes);
  if (!Number.isInteger(bytes) || bytes < 0 || bytes > WORKSPACE_LIMITS.totalBytes) return null;
  if (w.files.length === 0 || w.files.length > WORKSPACE_LIMITS.files) return null;
  const list: WorkspaceManifest["list"] = [];
  for (const f of w.files) {
    if (!isRecord(f) || typeof f.path !== "string" || typeof f.sha256 !== "string" || !SHA_RE.test(f.sha256)) return null;
    const b = Number(f.bytes);
    if (!Number.isInteger(b) || b < 0) return null;
    list.push({ path: f.path.slice(0, 400), bytes: b, sha256: f.sha256, encoding: f.encoding === "base64" ? "base64" : "utf8" });
  }
  const skipped = Number(w.skipped);
  return { files: list.length, bytes, sha256: w.sha256, skipped: Number.isInteger(skipped) && skipped >= 0 ? skipped : 0, list };
}

export interface StoredWorkspace {
  artifactId: string;
  sha256: string;
  attempt: number;
  jobId: string;
}

/** payload.workspace = { upload: true }: the worker keeps this task's workspace for the next revision. */
export function workspaceUploadFlag(): { workspace: { upload: true } } {
  return { workspace: { upload: true } };
}

/**
 * The payload keys that bring a stored workspace back: the artifact as an input named workspace.json, and
 * workspace.restore with the sha256 the worker checks before it unpacks anything. Pure.
 */
export function workspaceRestorePayload(ws: StoredWorkspace): {
  inputs: string[];
  inputFiles: Array<{ assetId: string; name: string }>;
  workspace: { upload: true; restore: { artifactId: string; sha256: string; attempt: number; fromJobId: string } };
} {
  return {
    inputs: [ws.artifactId],
    inputFiles: [{ assetId: ws.artifactId, name: WORKSPACE_INPUT_NAME }],
    workspace: { upload: true, restore: { artifactId: ws.artifactId, sha256: ws.sha256, attempt: ws.attempt, fromJobId: ws.jobId } },
  };
}

/**
 * A payload with the restore keys merged in: the inputs it already has are kept (the workspace is added last), and so
 * are its inputFiles. Without a workspace, or with a malformed one, or when the inputs are full or already name a
 * workspace.json, the payload only gets the upload flag. Pure; the payload is not changed.
 */
export function withWorkspaceRestore(payload: Record<string, unknown>, ws: StoredWorkspace | null): Record<string, unknown> {
  const inputs = Array.isArray(payload.inputs) ? (payload.inputs as unknown[]) : [];
  const inputFiles = Array.isArray(payload.inputFiles) ? (payload.inputFiles as unknown[]) : [];
  const usable =
    ws !== null &&
    UUID_RE.test(ws.artifactId) &&
    SHA_RE.test(ws.sha256) &&
    UUID_RE.test(ws.jobId) &&
    Number.isInteger(ws.attempt) &&
    ws.attempt > 0 &&
    !inputs.includes(ws.artifactId) &&
    inputs.length < MAX_INPUTS &&
    !inputFiles.some((f) => isRecord(f) && f.name === WORKSPACE_INPUT_NAME);
  if (!usable) return { ...payload, ...workspaceUploadFlag() };
  const r = workspaceRestorePayload(ws);
  return { ...payload, inputs: [...inputs, ...r.inputs], inputFiles: [...inputFiles, ...r.inputFiles], workspace: r.workspace };
}

/**
 * The payload a claiming worker gets. A worker without the run-workspace capability (older than 0.25.0) cannot unpack
 * a workspace, so the restore keys are taken out for it: workspace.restore, and the artifact from inputs and
 * inputFiles. It then does not download the bundle and its TASK.md does not list in/workspace.json; PROMPT.md falls back
 * to the summary of the last version when in/workspace/ is missing. The job row keeps the full payload, so a retry on a
 * 0.25.0 worker still restores. Pure; the payload is not changed.
 */
export function payloadForWorker(payload: Record<string, unknown>, capabilities: readonly string[]): Record<string, unknown> {
  if (capabilities.includes(RUN_WORKSPACE_CAPABILITY)) return payload;
  const restore = restoredWorkspaceOf(payload);
  if (!restore) return payload;
  const workspace = { ...(payload.workspace as Record<string, unknown>) };
  delete workspace.restore;
  const out: Record<string, unknown> = { ...payload, workspace };
  if (Array.isArray(payload.inputs)) out.inputs = (payload.inputs as unknown[]).filter((i) => i !== restore.artifactId);
  if (Array.isArray(payload.inputFiles)) out.inputFiles = (payload.inputFiles as unknown[]).filter((f) => !(isRecord(f) && f.assetId === restore.artifactId));
  return out;
}

/** The workspace a payload restores, when it names one. Pure. */
export function restoredWorkspaceOf(payload: unknown): { artifactId: string; sha256: string; attempt: number | null } | null {
  if (!isRecord(payload) || !isRecord(payload.workspace) || !isRecord(payload.workspace.restore)) return null;
  const r = payload.workspace.restore;
  if (typeof r.artifactId !== "string" || !UUID_RE.test(r.artifactId) || typeof r.sha256 !== "string") return null;
  return { artifactId: r.artifactId, sha256: r.sha256, attempt: Number.isInteger(r.attempt) ? (r.attempt as number) : null };
}

export type ArtifactRole = "workspace" | "page" | "video" | "still" | "result" | "file";

/** What an artifact is for, from its name and type: the workspace, the page, a rendered video, a still, result.json. Pure. */
export function artifactRole(name: string, contentType = ""): ArtifactRole {
  const n = name.toLowerCase();
  const t = contentType.toLowerCase();
  if (n === WORKSPACE_ARTIFACT) return "workspace";
  if (n === "agent-page.json") return "page";
  if (n === "agent-result.json") return "result";
  if (n.endsWith(".mp4") || t.startsWith("video/")) return "video";
  if (t.startsWith("image/") || /\.(png|jpe?g|webp|gif)$/.test(n)) return "still";
  return "file";
}

/** One line for a listing of a stored workspace: what it holds and where an agent key downloads it. Pure. */
export function workspaceArtifactLine(ws: { artifactId: string; attempt: number; files: number; bytes: number; sha256: string; createdAt?: Date | string | null }, urlBase = "/api/agent/artifacts"): {
  kind: "workspace";
  id: string;
  name: string;
  attempt: number;
  files: number;
  bytes: number;
  sha256: string;
  url: string;
  createdAt: string | null;
} {
  return {
    kind: "workspace",
    id: ws.artifactId,
    name: WORKSPACE_ARTIFACT,
    attempt: ws.attempt,
    files: ws.files,
    bytes: ws.bytes,
    sha256: ws.sha256,
    url: `${urlBase}/${ws.artifactId}`,
    createdAt: ws.createdAt ? new Date(ws.createdAt).toISOString() : null,
  };
}

/**
 * Which job made a finished produce version: the stage output key that links the version to its workspace. A revision
 * restores only the workspace that job uploaded. Without the link it would take the run's newest workspace, which is
 * older than the version when that version kept none (a worker older than 0.25.0, or a bundle the worker could not
 * pack), and the agent would edit the wrong files and lose the change the owner already asked for.
 */
export const PRODUCE_JOB_KEY = "produceJobId";

/** The job a finished produce stage output was made by (PRODUCE_JOB_KEY), or null for an output from before it. Pure. */
export function produceJobOf(output: unknown): string | null {
  if (!isRecord(output)) return null;
  const v = output[PRODUCE_JOB_KEY];
  return typeof v === "string" && UUID_RE.test(v) ? v.toLowerCase() : null;
}

/** The attempt a facade job's workspace belongs to: payload.facadeAttempt, else 1. Pure. */
export function workspaceAttemptOf(payload: unknown, fallback = 1): number {
  if (isRecord(payload) && Number.isInteger(payload.facadeAttempt) && (payload.facadeAttempt as number) > 0) return payload.facadeAttempt as number;
  return fallback;
}
