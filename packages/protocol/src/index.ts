/**
 * Worker <-> portal protocol (version 1).
 *
 * Workers only make outbound HTTPS calls. All endpoints live under
 * /api/worker and, except /enroll, require `Authorization: Bearer <token>`.
 *
 *   POST /api/worker/enroll                      EnrollRequest  -> EnrollResponse
 *   POST /api/worker/claim                       ClaimRequest   -> ClaimResponse | 204 (long-polls up to waitSeconds)
 *   POST /api/worker/jobs/:id/heartbeat          HeartbeatRequest -> HeartbeatResponse
 *   PUT  /api/worker/jobs/:id/artifacts/:name    raw body       -> ArtifactResponse
 *   POST /api/worker/jobs/:id/complete           CompleteRequest -> { ok: true }
 *   POST /api/worker/jobs/:id/fail               FailRequest    -> { ok: true }
 *   GET  /api/worker/update                      -> UpdateInfoResponse (the worker's self-test)
 *   POST /api/worker/update                      UpdateCheckRequest -> UpdateCheckResponse (worker 0.8.0+)
 *   POST /api/worker/update/report               UpdateReportRequest -> { ok: true }
 *
 * This file contains types only, so the worker can import it with
 * `import type` and run without any npm dependencies.
 */

export const PROTOCOL_VERSION = 1;

/** What a worker can run. The portal only hands out jobs whose capability the worker reports. */
export type Capability =
  | "echo"
  | "ffmpeg"
  /** The worker builds cross-fades between shots (ffmpeg xfade) and accepts the longer shot timeline they need. */
  | "xfade"
  /** render-video honours narrationTempo: the narration is played at a small tempo change (ffmpeg atempo). Worker 0.6.0+. */
  | "narration-tempo"
  /**
   * render-video honours payload.audio: a music bed ducked under the narration (looped or trimmed to the cut),
   * synthesised ambience, accents and a mastered loudness. Reported only where ffmpeg has every filter of that chain.
   * Worker 0.7.0+.
   */
  | "audio-mix"
  /** render-video draws captions with payload.captionStyle (size, outline, shadow, margins, wrap width). Worker 0.7.0+. */
  | "caption-style"
  /**
   * render-video runs engine hermes-mux: the run's narration (and its mix) laid on a picture Hermes rendered, with the
   * shared audio chain; a short picture holds its last frame (tpad). Reported only where ffmpeg has the audio-mix chain
   * and tpad. Worker 0.13.0+.
   */
  | "hermes-mux"
  | "tts-kokoro"
  | "remotion-2d"
  /**
   * render-video renders engine html-capture: an HTML template captured frame by frame in the headless Chromium of the
   * Remotion project. Reported only after a 1-second probe page rendered on this machine with its one network request
   * blocked. Worker 0.10.0+.
   */
  | "html-capture"
  /**
   * The worker takes still frames of an html-capture page (job type preview-frames): an installed pack's page or a page
   * uploaded with the job (html-design), with the run's props, through the same isolation as html-capture. Reported
   * only after the html-capture probe and a still of the probe page passed on this machine. Worker 0.11.0+.
   */
  | "preview-frames"
  /**
   * render-video renders engine command: a style pack's fixed render argv run with the tools its environment
   * installed, then the shared encode, caption, audio and probe steps. Reported where ffmpeg runs. Worker 0.12.0+.
   */
  | "command"
  | "remotion-3d"
  | "godot"
  | "manim"
  /**
   * The worker's studio bridge has the skill tools (hermes-search-skills, hermes-get-skill, hermes-list-skill-versions,
   * hermes-report-skill-issue): a Muse task reads the studio skill library through the portal's gateway. Worker 0.24.0+.
   */
  | "hermes-skills"
  /**
   * The worker keeps an agent task's workspace (agent-workspace.json) and restores the previous one into
   * in/workspace/ when the portal asks (payload.workspace). Worker 0.25.0+.
   */
  | "run-workspace"
  /**
   * The worker's studio bridge has hermes-ask and hermes-answer: a Muse task asks Hermes a question through the portal,
   * which relays it server-side and stores the answer for the task to poll. Worker 0.26.0+.
   */
  | "hermes-ask"
  | "asset-lock-v1"
  | "visual-cell-v1"
  | "muse-still"
  | "muse-attach"
  /**
   * A style pack this worker installed (style-packs.json) and whose renderer probe passed here, at exactly this
   * version: `pack:<id>@<version>`. Worker 0.9.0+. The portal queues a render of a pack under this capability.
   */
  | `pack:${string}`
  /**
   * An environment a style pack's recipe installed on this worker (`env:<id>@<version>`, <home>/envs/<id>@<version>/),
   * reported only after its probe passed here. Worker 0.12.0+.
   */
  | `env:${string}`
  /**
   * An agent skill this worker installed from agent-skills.json (`skill:<id>@<version>`, <home>/agent-skills/), reported
   * only where the Muse agent takes tasks. Worker 0.17.0+. The portal queues a Muse render of that skill under it.
   */
  | `skill:${string}`;

export const CAPABILITIES: readonly Capability[] = [
  "echo",
  "ffmpeg",
  "xfade",
  "narration-tempo",
  "audio-mix",
  "caption-style",
  "hermes-mux",
  "tts-kokoro",
  "remotion-2d",
  "html-capture",
  "preview-frames",
  "command",
  "remotion-3d",
  "godot",
  "manim",
  "hermes-skills",
  "run-workspace",
  "hermes-ask",
  "asset-lock-v1",
  "visual-cell-v1",
  "muse-still",
  "muse-attach",
];

/**
 * `tick`: run until the queue is empty, then exit.
 * `hold`: stay online for a time budget (~55 min), then exit (Muse hourly task).
 * `daemon`: run forever (VPS / GPU box).
 */
export type WorkerMode = "tick" | "hold" | "daemon";

export type JobType =
  | "echo"
  | "smoke-test"
  | "analyze-video"
  | "render-preview"
  | "qc-video"
  | "tts"
  | "render-video"
  /** Still frames of an html-capture page with a run's props, before the voice and the render (worker 0.11.0+). */
  | "preview-frames"
  | "fetch-asset"
  | "agent-task";

export interface EnrollRequest {
  code: string;
  name: string;
  host: "muse" | "vps" | "local";
  capabilities: Capability[];
  version: string;
}

export interface EnrollResponse {
  workerId: string;
  token: string;
}

/**
 * Device approval (0.42.0): pairing without a secret in a chat.
 *
 * The machine asks for a pairing, keeps `deviceCode` to itself (0600 `app/pair.json`, never printed), prints `userCode`
 * and `verifyUrl`, and waits. The owner opens the link or types the code in the portal and approves; only then does
 * `deviceCode` buy a worker token. `userCode` is not a secret — it does nothing without a signed-in owner — which is
 * what makes it safe in a transcript.
 */
export interface DevicePairStartResponse {
  /** The secret. Never printed, never in argv; the portal stores only its hash. */
  deviceCode: string;
  /** Not a secret: `WDJB-MJHT`. Safe to show the owner, safe in a chat log. */
  userCode: string;
  /** `<portal>/pair?c=WDJB-MJHT` — opens the approval page. Following it approves nothing by itself. */
  verifyUrl: string;
  expiresAt: string;
  intervalSec: number;
}

/** One poll of the pairing. Everything but `paired` means the machine keeps waiting or gives up. */
export interface DevicePairTokenResponse {
  status: "pending" | "approved" | "denied" | "expired" | "claimed" | "paired";
  /** Present only when `status` is `paired`, exactly once. */
  workerId?: string;
  token?: string;
  name?: string;
}

/** Latest worker release. Workers older than this are shown as out of date in the portal. */
export const WORKER_VERSION = "0.43.0";

/** One thing a worker proved about itself, and how (worker 0.43.0+). */
export interface ReadinessEvidence {
  /** What was checked, in the worker's own words, e.g. "a render this machine cannot run is refused by name". */
  item: string;
  /** true = proved here and now, false = the check failed, null = it could not be judged on this machine. */
  ok: boolean | null;
  /** The probe's own words: the error, the reason a capability is withheld, or what proved it. */
  detail: string | null;
}

/**
 * What a worker can prove about itself (worker 0.43.0+). Until this existed, a worker that had enrolled and was holding
 * read as ready — even with a browser that drew black, packs that never arrived, or nothing that starts its agent. The
 * portal shows this instead: `ready` is a claim with evidence behind it, `degraded` names what is missing, and a worker
 * that has not reported yet is `provisioning`.
 *
 * `refusal` is the answer to the worst silent failure in the installer review: a browser fallback that succeeds. A
 * machine that cannot run a job must say so by name, so the probe here asks for an engine this worker has none for and
 * fails if anything but a named refusal comes back.
 */
export interface ReadinessReport {
  /** ready = every check passed; degraded = at least one did not, and `reasons` says which. */
  state: "ready" | "degraded";
  at: string;
  version: string;
  render: {
    /** The Chromium the worker would draw with, and where it is: a pin that moved is a different machine's problem. */
    browser: string | null;
    browserPath: string | null;
    webgl: WebglStatusReport | null;
    /** Capabilities whose probes failed or never ran here, with the probe's own reason. */
    withheld: { capability: string; reason: string }[];
    /** Renderer capabilities whose probe passed on this machine. */
    proved: string[];
  };
  /** What starts the agent: the hook, a pinned command, or nothing this worker can see. */
  wake: { mechanism: "muse-hook" | "command" | "none"; provedAt: string | null; detail: string | null };
  /** A job this worker cannot run is refused by name — never quietly handed to a fallback renderer. */
  refusal: ReadinessEvidence;
  /** Why the state is not ready, in the order the installer would fix them. */
  reasons: string[];
}

export interface ClaimRequest {
  capabilities: Capability[];
  /** Job types this worker's code can run. The portal never hands it any other type. */
  jobTypes?: JobType[];
  mode: WorkerMode;
  version: string;
  /** Long-poll: the portal may hold the request up to this many seconds (max 25) waiting for a job. */
  waitSeconds?: number;
  /** The environments this worker's packs need and how their installs stand (worker 0.12.0+). */
  environments?: EnvironmentReport[];
  /** The worker's Full Agent decision and why (worker 0.32.0+): the profile file, an environment override, and the
   * effective state. Lets the portal name the exact reason `agent-task` is not advertised. */
  agentStatus?: AgentStatusReport;
  /** What keeps this machine's agent awake (worker 0.40.0+), so "online with every capability and doing nothing" is a
   * fact the portal can show instead of a puzzle an owner solves with `crontab -l` on each VM. */
  runtimeStatus?: RuntimeReport;
  /** This machine's WebGL2 verdict (worker 0.34.0+): why the packs that draw with WebGL2 are withheld. The probe is the
   * one `detectCapabilities` already runs, so the report and the advertised capabilities cannot disagree. */
  webglStatus?: WebglStatusReport;
  /** What this worker proved about itself (worker 0.43.0+): the render evidence, the wake, and the refusal path. */
  readiness?: ReadinessReport;
}

/**
 * The WebGL2 verdict behind the `pack:*` capabilities that need a GPU-less Chromium to draw (worker 0.34.0+).
 * `needed` is false when this machine neither has nor is named a pack that draws with WebGL2: then nothing is withheld
 * and there is nothing to explain. When `needed` and `!ready`, the portal can print `reason` and name the packs it
 * costs; when `needed`, `ready` and `missing` is non-empty, the pack was never installed and the installer is the
 * repair.
 */
export interface WebglStatusReport {
  /** Whether this machine wants a pack that draws with WebGL2 — one is installed, or the style index names one. */
  needed: boolean;
  /** Whether the probe passed. Always true when `!needed`. */
  ready: boolean;
  /** The probe's own failure text when it failed (e.g. "WebGL2 context unavailable"), else null. */
  reason: string | null;
  /** The WebGL2 packs actually installed here, whatever the verdict: what a failure costs. */
  packs: string[];
  /** Style-index packs that draw with WebGL2 and are NOT installed here (worker 0.40.0+): what tells "withheld" apart
   * from "never arrived". Absent from a worker older than that, which reads as "not reported". */
  missing?: string[];
}

/**
 * What keeps this worker's agent awake (worker 0.40.0+, and `wakeMechanism` from 0.42.0). A worker can be online with
 * every capability and still do nothing, because nothing starts its agent when a job lands — five of ten workers in one
 * batch did exactly that. This report makes the difference visible in the portal instead of in `crontab -l` on each
 * machine.
 *
 * `agentWake` alone was the wrong model: it asks whether a shell command is pinned in `app/agent-wake`, and the Muse
 * fleet wakes by the agent's own hook reading `inbox/` — no command exists to pin, so those machines reported "no
 * wake" while their agents were running. `wakeMechanism` names which wake a machine actually has.
 */
export interface RuntimeReport {
  /** The mode this process runs in: hold (a timer starts it), tick, or daemon (always on). */
  mode: WorkerMode;
  /** What starts it: a systemd user unit, a crontab entry, or nothing this worker can see. */
  scheduler: "systemd" | "cron" | "none";
  /** Whether `<home>/app/agent-wake` names a command (install.sh --agent-wake) that starts the agent on a job. */
  agentWake: boolean;
  /** Which wake this machine has: its agent's own hook, a pinned command, or nothing it can see. */
  wakeMechanism?: "muse-hook" | "command" | "none";
  /** The hook's name when one is installed, e.g. "venstudio-inbox"; null when there is none. */
  hookId?: string | null;
  /** Something runs the hook: a fresh poll marker, a systemd unit, or a crontab line naming the file. */
  hookEnabled?: boolean;
  /** ISO time of the hook's last run, from the marker it touches on every run — null until it has run once. */
  lastHookPoll?: string | null;
  /** Folders with TASK.md and no DONE/FAILED.json/CANCELLED, untouched for hours: leftovers, not work. */
  staleInboxTasks?: number;
  /** When that command last ran here, and why it last failed, or null. */
  wakeLastAt: string | null;
  wakeLastError: string | null;
  /** Live task folders in inbox/ right now: TASK.md, no out/DONE, no out/FAILED.json, no out/CANCELLED. */
  waiting: number;
}

/**
 * The Full Agent decision a worker made on this start (worker 0.32.0+). `enabled` is what actually gates `agent-task`
 * and the `muse-*`, `hermes-*` and `skill:*` capabilities; `profile` and `override` say why it came out that way.
 */
export interface AgentStatusReport {
  /** What the `agent-profile` file holds, or null when the file is absent or names something else. */
  profile: "muse-full" | "standard" | null;
  /** The operator's `VENSTUDIO_AGENT_TASKS`, or null when it is unset. When set (even to "0") it overrides the file. */
  override: string | null;
  /** The effective decision: true only in hold mode, with the override unset, when the profile file says `muse-full`. */
  enabled: boolean;
}

/**
 * One environment on a worker: installing, ready (its probe passed; also reported as env:<id>@<version>), failed, or
 * unsupported (worker 0.23.1+: this worker cannot install it, e.g. it runs as root, so it is skipped and not retried).
 */
export interface EnvironmentReport {
  id: string;
  version: string;
  status: "installing" | "ready" | "failed" | "unsupported";
  /** Why it failed, or what it is doing. */
  detail: string;
  /** The packs that use it, as <id>@<version>. */
  packs: string[];
  /** When the status last changed (ISO 8601). */
  at: string;
}

export interface ClaimedJob {
  id: string;
  type: JobType;
  capability: Capability;
  payload: Record<string, unknown>;
  attempt: number;
  /** ISO timestamp. Send a heartbeat well before this or the job returns to the queue. */
  leaseExpiresAt: string;
  heartbeatIntervalSeconds: number;
  /**
   * Worker 0.22.0+, agent-task only: the secret for this one task's studio bridge (docs/muse-bridge.md). It goes into
   * a 0600 file in the task folder and nowhere else, and it stops working when the task ends. Absent for other jobs
   * and for workers that do not know the bridge.
   */
  bridgeToken?: string;
}

export interface ClaimResponse {
  job: ClaimedJob;
}

export interface HeartbeatRequest {
  /** 0..1 */
  progress?: number;
  message?: string;
}

export interface HeartbeatResponse {
  leaseExpiresAt: string;
  /** True when someone cancelled the job in the portal. Stop work and exit the job. */
  cancel: boolean;
}

export interface ArtifactResponse {
  name: string;
  bytes: number;
  sha256: string;
}

export interface CompleteRequest {
  result?: Record<string, unknown>;
  message?: string;
}

export interface FailRequest {
  error: string;
  /** False for errors that will fail again (bad input). The portal then skips remaining retries. */
  retryable: boolean;
}

export interface ApiError {
  error: string;
}

// ---------------------------------------------------------------------------
// Signed self-update (worker 0.8.0+). See docs/worker-updates.md and apps/portal/lib/update-manifest.ts.

export interface UpdateManifestFile {
  name: "venstudio-worker.ts" | "render-remotion.json" | "style-packs.json" | "env-packs.json" | "agent-skills.json";
  sha256: string;
  bytes: number;
}

/** Signed by the portal's Ed25519 key over "venstudio-update-manifest-v1\n" + canonical JSON without `signature`. */
export interface UpdateManifest {
  format: 1;
  keyId: string;
  workerId: string;
  version: string;
  pin: boolean;
  release: string;
  issuedAt: string;
  expiresAt: string;
  files: UpdateManifestFile[];
  signature: string;
}

export interface UpdateCheckRequest {
  version: string;
  /** SHA-256 of each file the worker has; the bundle is null without a Remotion project, "unknown" without its marker. */
  files: { "venstudio-worker.ts": string; "render-remotion.json": string | null; "style-packs.json"?: string | null; "env-packs.json"?: string | null; "agent-skills.json"?: string | null };
  /** Id of the key this worker pinned, if any. */
  keyId?: string;
}

export interface UpdateCheckResponse {
  /** Null when nothing is offered (current, updates off, or waiting for the owner's approval). */
  manifest: UpdateManifest | null;
  reason: "current" | "off" | "awaiting-approval" | "approved" | "auto";
}

export interface UpdateInfoResponse {
  keyId: string;
  mode: "auto" | "approve" | "off";
  /**
   * Worker 0.19.0+: the sha256 of the install.sh this portal serves, so a worker that has no Remotion project can run
   * that installer itself and check the file it fetched against this. Absent from older portals.
   */
  installSha256?: string;
}

export interface UpdateReportRequest {
  status: "ok" | "refused" | "rolled_back" | "failed";
  /** The version this result is about (the one installed for "ok", the one refused or rolled back otherwise). */
  version: string;
  detail: string;
}
