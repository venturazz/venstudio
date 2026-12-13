/**
 * Thinking stages that the Muse agent can do instead of Hermes (docs/muse-agent-tasks.md, "Stages on Muse"): the task
 * the portal sends, how its answer is read back, and which runs may ask for it. Pure: no database, no network.
 *
 * Hermes answers one ask at a time through its gate. A run that asks for Muse sends the same prompt to the Muse
 * agent's inbox as a file, gets result.json back, and checks it with the validator that checks Hermes's answer for the
 * same stage. Gates, review cards and approval do not change.
 */
import { MUSE_RESULT_SCHEMA, MUSE_TIMEOUT_SEC, clipText, contextIssues, validateMuseResult, type ContextFile, type MuseWorkerFacts } from "./muse-task.ts";
import { versionBefore } from "./muse-task.ts";
import type { ChatMessage } from "./director.ts";
import { PAGE_BUNDLE_KIND } from "./page-bundle.ts";
import { PRODUCE_TIMEOUT_SEC } from "./produce.ts";
import { withWorkspaceRestore, workspaceUploadFlag, type StoredWorkspace } from "./run-workspace.ts";

/**
 * The stages that may run on Muse, including html-design: the agent writes the page as index.html beside its
 * result.json, so a look that needs a page of its own is not Hermes-only. The production stages (preview, voice,
 * render, qc) still run where they always did.
 */
export const MUSE_THINK_STAGES = ["idea", "research", "script", "storyboard", "scene-spec", "skill-brief", "html-design"] as const;
export type MuseThinkStage = (typeof MUSE_THINK_STAGES)[number];

export function isMuseThinkStage(v: unknown): v is MuseThinkStage {
  return typeof v === "string" && (MUSE_THINK_STAGES as readonly string[]).includes(v);
}

/** Stages the run may give to Muse: the thinking stages, and the render of a Hermes-skill style (engine hermes). */
export type MuseStage = MuseThinkStage | "render";
const MUSE_STAGES: readonly MuseStage[] = [...MUSE_THINK_STAGES, "render"];

/**
 * Who renders a run whose style only the portal can draw (engine hermes): "muse" (a Muse worker with the skill),
 * "hermes" (the portal, research only), or null when the run did not choose and the render stage decides.
 */
export type RenderExecutor = "muse" | "hermes";

/** `pipeline_runs.config.executors`: the stages this run sends to Muse. Absent: the render stage decides by itself. */
export type StageExecutors = Partial<Record<MuseThinkStage, "muse">> & { render?: RenderExecutor };

/** First worker that accepts video.mp4 from a render task (and reports PROGRESS.json and FAILED.json). */
export const MUSE_STAGE_WORKER_VERSION = "0.16.0";

/** Reads a stored `executors` value: known stages set to "muse" only, plus the render's explicit "hermes". */
export function parseStageExecutors(raw: unknown): StageExecutors {
  const out: StageExecutors = {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return out;
  const r = raw as Record<string, unknown>;
  for (const stage of MUSE_STAGES) if (r[stage] === "muse") out[stage] = "muse";
  // "hermes" is only a render choice: it keeps the portal instead of a Muse worker (research only).
  if (r.render === "hermes") out.render = "hermes";
  return out;
}

/** The render's explicit executor, or null when the run did not choose and the render stage decides by itself. */
export function renderExecutor(executors: StageExecutors | undefined): RenderExecutor | null {
  const v = executors?.render;
  return v === "muse" || v === "hermes" ? v : null;
}

/** What the render stage knows about the Muse side: whether a skill exists and why a worker cannot take it. */
export interface RenderReadiness {
  skill: boolean;
  refusals: readonly string[];
}

/**
 * Where a run's render goes (owner decision, 2026-11-26): the worker first, the portal only by explicit choice or when
 * no Muse renderer can take it — and then the stage carries the reason instead of rendering quietly.
 * `ready` is null when the render stage did not need to ask (the run already said "muse").
 */
export function renderRoute(
  executors: StageExecutors | undefined,
  ready: RenderReadiness | null,
): { route: "muse" | "portal"; note?: string } {
  const choice = renderExecutor(executors);
  if (choice === "hermes") return { route: "portal" };
  if (ready === null || (ready.skill && ready.refusals.length === 0)) return { route: "muse" };
  const why = ready.refusals.length > 0 ? ` ${ready.refusals.join(". ")}.` : "";
  return {
    route: "portal",
    note: `No Muse renderer is ready, so the portal draws this video with Hermes: research only, never published.${why}`,
  };
}

/**
 * The stages sent to Muse when the owner chooses "Muse does the work" on New Video: every thinking stage, and the
 * render of a style Hermes would otherwise render (engine hermes). Other engines already render on workers.
 */
export function museThinkingExecutors(): StageExecutors {
  return Object.fromEntries(MUSE_STAGES.map((s) => [s, "muse" as const])) as StageExecutors;
}

export function runsOnMuse(executors: StageExecutors | undefined, stage: string): boolean {
  if (!(MUSE_STAGES as readonly string[]).includes(stage)) return false;
  if (stage === "render") return executors?.render === "muse";
  return executors?.[stage as MuseThinkStage] === "muse";
}

/** The label the run page shows, or null when nothing goes to Muse. */
export function executorsText(executors: StageExecutors | undefined): string | null {
  const stages = MUSE_STAGES.filter((s) => runsOnMuse(executors, s));
  if (stages.length === 0) return executors?.render === "hermes" ? "The portal renders (research only)" : null;
  const base = `Muse does the ${stages.join(", ")}`;
  return executors?.render === "hermes" ? `${base} (except the render: the portal draws it, research only)` : base;
}

/** The ask Hermes would get, as one document for PROMPT.md: each message under its role. Pure. */
export function messagesText(messages: readonly ChatMessage[]): string {
  return messages.map((m) => `## ${m.role}\n\n${m.content.trim()}\n`).join("\n");
}

const PROMPT_MAX_BYTES = 150 * 1024;

const SHORT_PROMPT =
  "Do the task written in PROMPT.md. Do not answer in chat. Save your answer as out/result.json: valid JSON in the schema given in SPEC.json, " +
  "and nothing else in that file. Keep out/PROGRESS.json up to date while you work. When result.json is complete, create out/DONE. " +
  "If you cannot do it, write out/FAILED.json with the reason.";

/**
 * A page task: the same Hermes prompt, but the page is written into out/ as files and the JSON only carries the note
 * and the scenes. This is the work Hermes does when it writes a page by hand — write it, render one frame, look at it,
 * fix what is wrong — and the agent is told to do that instead of answering in one pass.
 */
const SHORT_PAGE_PROMPT =
  "Do the task written in PROMPT.md. Do not answer in chat. Write the page itself into out/: out/index.html and, if the page needs them, " +
  "out/*.js, out/*.css, out/*.svg. Save out/result.json with only the note and the scenes, in the schema of SPEC.json. " +
  "Work the way a person would: after the page exists, render one frame of it, look at that frame, fix what is wrong, and render again — " +
  "at least twice — before you call it finished. Keep out/PROGRESS.json up to date while you work. When the page draws, create out/DONE. " +
  "If you cannot do it, write out/FAILED.json with the reason.";

/**
 * The page task when the worker installs its measuring tools (worker 0.20.0, "Measuring a page" in
 * docs/muse-agent-tasks.md): look and measure with tools/ instead of guessing, one change at a time. The worker checks
 * the measurement log against the page before it uploads anything, so the claims in the note are numbers it can re-run.
 */
const MEASURED_PAGE_PROMPT =
  "Do the task written in PROMPT.md. Do not answer in chat. Write the page itself into out/: out/index.html and, if the page needs them, " +
  "out/*.js, out/*.css, out/*.svg. Save out/result.json with only the note and the scenes, in the schema of SPEC.json; write the scenes early, " +
  "the measuring tools draw the page on their timeline. If TASK.md lists measuring tools (tools/stills, tools/probe, tools/compare), measure, do not guess: " +
  "take stills and look at them, give the page a measure function and probe the numbers that decide whether a shot works, change one thing, " +
  "measure again. The tools are limited, so spend them on the moments that matter, and make every claim in your note about the picture a probe " +
  "you ran. If TASK.md lists none, render a frame, look at it, fix what is wrong and render again, at least twice. Keep out/PROGRESS.json up to date. " +
  "When the page you measured last is the one in out/, create out/DONE. If you cannot do it, write out/FAILED.json with the reason.";

/** What the worker needs to measure a page: the pack it loads as ../pack/, and the render's frame and timeline. */
export interface PageMeasure {
  pack: { id: string; version: string };
  width: number;
  height: number;
  fps: number;
  transitionSec: number;
}

/**
 * The agent-task payload for one thinking stage: the Hermes prompt as PROMPT.md, the schema as SPEC.json, result.json
 * as the one output, and the run and stage so the portal finds the answer again. Pure.
 */
export function museStagePayload(o: { stage: MuseThinkStage; prompt: string; runId: string; project: string; measure?: PageMeasure | null }): Record<string, unknown> {
  const page = o.stage === "html-design";
  // Only a page is measured; a worker older than 0.20.0 ignores the block and the task reads as before.
  const measure = page && o.measure ? o.measure : null;
  const files = page ? [{ name: "result.json", format: "json" }, { name: "index.html", format: "html" }] : [{ name: "result.json", format: "json" }];
  const context: ContextFile[] = [
    { name: "PROMPT.md", text: clipText(o.prompt, PROMPT_MAX_BYTES) },
    {
      name: "SPEC.json",
      text: JSON.stringify({ kind: "result", files, stage: o.stage, schema: MUSE_RESULT_SCHEMA[o.stage] }, null, 2) + "\n",
    },
  ];
  return {
    inputs: [],
    mode: "hold",
    runId: o.runId,
    stage: o.stage,
    museStage: o.stage,
    project: o.project.slice(0, 120),
    prompt: measure ? MEASURED_PAGE_PROMPT : page ? SHORT_PAGE_PROMPT : SHORT_PROMPT,
    ...(measure ? { measure } : {}),
    deliverable: page ? "the page as out/index.html, and result.json with its note and scenes" : `result.json for the ${o.stage} step`,
    outputs: page ? ["result.json", "index.html"] : ["result.json"],
    context,
    timeoutSec: page ? MUSE_PAGE_TIMEOUT_SEC : MUSE_TIMEOUT_SEC,
    // Page work is kept (run workspace, worker 0.25.0), so its files can be looked at and revised later.
    ...(page ? workspaceUploadFlag() : {}),
  };
}

/**
 * The task text of a produce task (produce.ts). The brief is the owner's intent and is followed as such; how to make
 * the video is the agent's.
 */
const PRODUCE_PROMPT =
  "Produce one video. Read BRIEF.md (the owner's intent), NOTES.md (what you learned on earlier videos) and PROMPT.md (the deliverable and what the studio checks), then decide the idea, " +
  "write the narration and write the page together, as one piece of work. The skills in TASK.md are a library to read, not a recipe to copy. " +
  "Put the page in out/ (out/index.html and any small out/*.js, out/*.css, out/*.svg) and out/result.json in the schema of PROMPT.md; write " +
  "the scenes early, the measuring tools draw the page on their timeline. Measure, do not guess: take stills, look at them, probe the numbers " +
  "that decide whether a scene works, change one thing, measure again. Keep out/PROGRESS.json up to date. When the page you measured last is " +
  "the one in out/, create out/DONE. If you cannot make it, write out/FAILED.json with the reason.";

/**
 * Added to the task text when DIRECTION.md is sent. It is delivered as a context file, which every worker from 0.14.0
 * already writes and lists in TASK.md, so no worker change is needed: this sentence is what tells Muse how to read it.
 */
const PRODUCE_DIRECTION_PROMPT =
  " DIRECTION.md holds creative direction from the agent that planned this video: angles, tensions and references. Treat it as options, not a recipe: " +
  "pick one angle or propose a better one, and say in the `note` of result.json what you took and what you rejected, and why.";

/** DIRECTION.md: the direction under a short heading that says what it is. Pure. */
export function directionMarkdown(direction: string): string {
  return `# Direction\n\nCreative direction for this video. Options and tensions to weigh against BRIEF.md, which stays the owner's intent.\n\n${direction.trim()}\n`;
}

/**
 * The agent-task payload of a produce task: BRIEF.md and PROMPT.md as context, the page and result.json as outputs,
 * the skill library, and the measuring tools. The worker treats it as a page task (stage html-design) that may take
 * longer (worker 0.21.0); museStage stays "idea", the run's stage that waits for it. Pure.
 */
export function museProducePayload(o: {
  brief: string;
  prompt: string;
  notes?: string;
  direction?: string;
  runId: string;
  project: string;
  measure: PageMeasure;
  /** A revision (run workspace, worker 0.25.0): the last stored workspace of this run, restored into in/workspace/. */
  workspace?: StoredWorkspace | null;
}): Record<string, unknown> {
  const direction = o.direction?.trim();
  const context: ContextFile[] = [
    { name: "BRIEF.md", text: clipText(o.brief, 40 * 1024) },
    ...(direction ? [{ name: "DIRECTION.md", text: clipText(directionMarkdown(direction), 12 * 1024) }] : []),
    { name: "PROMPT.md", text: clipText(o.prompt, PROMPT_MAX_BYTES) },
    ...(o.notes ? [{ name: "NOTES.md", text: clipText(o.notes, 8 * 1024) }] : []),
  ];
  const payload: Record<string, unknown> = {
    inputs: [],
    mode: "hold",
    runId: o.runId,
    stage: "html-design",
    museStage: "idea",
    produce: true,
    skillLibrary: true,
    project: o.project.slice(0, 120),
    prompt: direction ? PRODUCE_PROMPT + PRODUCE_DIRECTION_PROMPT : PRODUCE_PROMPT,
    deliverable: "the whole video: out/result.json (idea, narration, scenes, note) and the page in out/",
    outputs: ["result.json", "index.html"],
    context,
    measure: o.measure,
    timeoutSec: PRODUCE_TIMEOUT_SEC,
  };
  // The worker keeps the workspace of every produce task, and a revision gets the last one back.
  return withWorkspaceRestore(payload, o.workspace ?? null);
}

/** Problems with a payload before it is queued, using the worker's own context rules. [] when it is usable. */
export function museStagePayloadIssues(payload: Record<string, unknown>): string[] {
  return contextIssues(Array.isArray(payload.context) ? (payload.context as ContextFile[]) : []);
}

/** Why a run cannot send its thinking to Muse right now, or []. Each reason is the thing to change. Pure. */
export function museStageRefusals(o: { portalFlag: boolean; workers: readonly MuseWorkerFacts[]; now?: Date }): string[] {
  // One version for every Muse stage: 0.16.0 takes thinking steps and renders, and reports progress and failures.
  const reasons: string[] = [];
  if (!o.portalFlag) reasons.push("Set MUSE_AGENT_TASKS=1 on the portal");
  const now = (o.now ?? new Date()).getTime();
  const ready = o.workers.filter((w) => w.status === "active" && w.jobTypes.includes("agent-task"));
  if (ready.length === 0) {
    reasons.push("No Muse worker reports agent-task: set VENSTUDIO_AGENT_TASKS=1 in the hold cron line on Muse");
    return reasons;
  }
  const current = ready.filter((w) => w.version && !versionBefore(w.version, MUSE_STAGE_WORKER_VERSION));
  if (current.length === 0) reasons.push(`Update the Muse worker to ${MUSE_STAGE_WORKER_VERSION} or later (older workers cannot report progress or failures, or return a rendered video)`);
  else if (!current.some((w) => w.lastSeenAt !== undefined && w.lastSeenAt !== null && now - new Date(w.lastSeenAt).getTime() < 75 * 60_000)) {
    reasons.push("No Muse worker has contacted the portal in the last 75 min");
  }
  return reasons;
}

/** A produce task needs the skill library, the longer wait and the measuring tools: worker 0.21.0. */
export const MUSE_PRODUCE_WORKER_VERSION = "0.21.0";

/** Why this run cannot be produced by Muse now, or []: the thinking refusals, then a worker new enough. Pure. */
export function museProduceRefusals(o: { portalFlag: boolean; workers: readonly MuseWorkerFacts[]; recipe: string; now?: Date }): string[] {
  const reasons = o.recipe === "html-design" ? [] : ["Muse produces only a page style (recipe html-design): pick one, or untick Muse produces"];
  reasons.push(...museStageRefusals(o));
  if (reasons.length > 0) return reasons;
  const ready = o.workers.filter((w) => w.status === "active" && w.jobTypes.includes("agent-task") && w.version && !versionBefore(w.version, MUSE_PRODUCE_WORKER_VERSION));
  if (ready.length === 0) reasons.push(`Update the Muse worker to ${MUSE_PRODUCE_WORKER_VERSION} or later (it gives the agent the skill library and the time a whole video takes)`);
  return reasons;
}

/** result.json as parsed data, for a caller that checks it with the exact validator its Hermes ask uses. Pure. */
export function museStageJson(text: string | null): { ok: true; value: unknown } | { ok: false; error: string } {
  if (text === null) return { ok: false, error: "The Muse agent finished but no result.json came back" };
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch (err) {
    return { ok: false, error: `The Muse agent's result.json is not valid JSON: ${(err as Error).message.slice(0, 120)}` };
  }
}

/**
 * The page files the agent left in out/, from the bundle the worker uploads (agent-page.json): index.html first, then
 * the rest by path. Null when the text is not a page bundle. Pure.
 */
export function parsePageBundle(text: string | null): { path: string; text: string }[] | null {
  if (text === null) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (r.kind !== PAGE_BUNDLE_KIND || typeof r.files !== "object" || r.files === null || Array.isArray(r.files)) return null;
  const files = Object.entries(r.files as Record<string, unknown>)
    .filter((e): e is [string, string] => typeof e[1] === "string")
    .map(([path, body]) => ({ path, text: body }));
  if (files.length === 0) return null;
  return files.sort((a, b) => (a.path === "index.html" ? -1 : b.path === "index.html" ? 1 : a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

export type MuseStageAnswer = { ok: true; value: unknown } | { ok: false; error: string };

/** Reads result.json for a stage with the stage's own validator. Pure. */
export function museStageAnswer(stage: MuseThinkStage, text: string | null, page?: ReadonlyArray<{ path: string; text: string }> | null): MuseStageAnswer {
  if (text === null) return { ok: false, error: "The Muse agent finished but no result.json came back" };
  const checked = validateMuseResult(stage, text, {}, page ?? null);
  if (checked.ok) return { ok: true, value: checked.value };
  return { ok: false, error: `The Muse agent's ${stage} answer was not usable: ${checked.issues.slice(0, 5).join("; ")}` };
}

/** A page is written, rendered and revised on the worker: three times the wait of a thinking step. */
export const MUSE_PAGE_TIMEOUT_SEC = 3 * MUSE_TIMEOUT_SEC;

/** How long a Muse stage waits for a worker to take its task before it is reported. */
export const MUSE_QUEUE_GIVE_UP_MIN = 90;
/** How often a waiting stage looks at its job. A finished job also resumes the run at once. */
export const MUSE_POLL_SEC = 30;

export type MuseJobFacts = { status: string; error: string | null; createdAt: Date | string };

export type MuseStagePoll = { kind: "wait"; text: string } | { kind: "read" } | { kind: "error"; error: string };

/** What a stage waiting on its Muse job does next. Pure. */
export function museStagePoll(job: MuseJobFacts | null, now: Date = new Date()): MuseStagePoll {
  if (!job) return { kind: "error", error: "The Muse task for this step no longer exists" };
  switch (job.status) {
    case "succeeded":
      return { kind: "read" };
    case "failed":
      return { kind: "error", error: job.error ? `The Muse agent's task failed: ${job.error}` : "The Muse agent's task failed" };
    case "cancelled":
      return { kind: "error", error: "The Muse agent's task was cancelled" };
    case "running":
      return { kind: "wait", text: "Muse is working on this step" };
    default: {
      const waitedMin = (now.getTime() - new Date(job.createdAt).getTime()) / 60_000;
      if (waitedMin >= MUSE_QUEUE_GIVE_UP_MIN) return { kind: "error", error: `No Muse worker took this step within ${MUSE_QUEUE_GIVE_UP_MIN} min` };
      return { kind: "wait", text: "Waiting for a Muse worker to take this step" };
    }
  }
}

/**
 * Whether a stage that this run gave to Hermes may move to Muse because Hermes is busy: only a thinking stage, only
 * when overflow is on, and never one that already goes to Muse. Pure.
 */
export function museOverflowApplies(o: { stage: string; executors: StageExecutors | undefined; overflowOn: boolean }): boolean {
  return o.overflowOn && isMuseThinkStage(o.stage) && !runsOnMuse(o.executors, o.stage);
}

// ---------------------------------------------------------------------------------------------------------------
// The render of a Hermes-skill style on Muse

export interface MuseRenderInput {
  runId: string;
  /** The installed skill the render runs with (venstudio-styles skills/, worker 0.17.0+). */
  skillRef: { id: string; version: string; status: "curated" | "candidate" };
  project: string;
  width: number;
  height: number;
  fps: number;
  durationSec: number;
  /** The narration the studio lays on afterwards (hermes-mux); sent to Muse as in/narration.<ext> to time the picture. */
  narration: { assetId: string; ext: "wav" | "mp3" | "ogg"; seconds: number };
  captions: string[];
  script: string;
  skill: { name: string; aliases: string[]; mode: string; input: string; output: string } | null;
  brief: { format: string; shots: unknown[]; text?: string } | null;
  contract: Record<string, unknown> | null;
  /** A revision: the owner's note on the previous video. */
  ownerNote?: string;
}

/** How long the worker waits for a render's out/DONE: four hours, like Hermes's project render budget. */
export const MUSE_RENDER_TIMEOUT_SEC = 4 * 3600;

const RENDER_PROMPT =
  "Render this video with the installed skill named in TASK.md (its folder is listed there): read its SKILL.md, then SKILL.md, BRIEF.md, CONTRACT.md and SPEC.json here, " +
  "use in/narration as the timing (the studio adds the sound afterwards and replaces any audio in your file), and save the finished " +
  "video as out/video.mp4. Keep out/PROGRESS.json up to date. Create out/DONE when video.mp4 is complete; if you cannot render it, " +
  "write out/FAILED.json with the reason.";

/** The agent-task payload that has Muse render a Hermes-skill video. Pure. */
export function museRenderPayload(i: MuseRenderInput): Record<string, unknown> {
  const sec = Math.round(i.durationSec);
  const skillMd = i.skill
    ? [
        `# Skill: ${i.skill.name}`,
        "",
        i.skill.aliases.length ? `Also installed as: ${i.skill.aliases.join(", ")}` : "",
        `Mode: ${i.skill.mode}`,
        "",
        "Use this skill exactly as Hermes has it: its own steps, tools and taste rules.",
        "The studio records the narration itself: skip any voiceover or TTS step of the skill and time everything to in/narration instead.",
        "",
        "## What the skill takes",
        "",
        i.skill.input,
        "",
        "## What it makes",
        "",
        i.skill.output,
        "",
      ]
        .filter((l, k, a) => l !== "" || a[k - 1] !== "")
        .join("\n")
    : "# No skill\n\nRender the video with your own tools from BRIEF.md, following CONTRACT.md.\n";
  const briefMd = [
    "# Brief",
    "",
    ...(i.brief?.text ? [i.brief.text, ""] : []),
    "## Shots",
    "",
    "```json",
    JSON.stringify(i.brief?.shots ?? [], null, 2),
    "```",
    "",
    "## Captions (burn them in, timed to the narration)",
    "",
    ...i.captions.map((c) => `- ${c}`),
    "",
    "## Approved script (the narration says exactly this)",
    "",
    i.script,
    "",
    ...(i.ownerNote ? ["## Owner's notes on the previous video (fix these; keep what they do not mention)", "", i.ownerNote, ""] : []),
  ].join("\n");
  const spec = {
    kind: "video",
    stage: "render",
    files: [{ name: "video.mp4", format: "mp4", codec: "H.264", width: i.width, height: i.height, fps: i.fps, durationSec: sec }],
    narration: { file: `in/narration.${i.narration.ext}`, seconds: Math.round(i.narration.seconds * 100) / 100 },
    audio: "The studio lays the narration (and any music) on afterwards and replaces whatever audio the file has. Picture and burned-in captions only.",
    captionsBurnedIn: true,
    researchOnly: true,
  };
  const context: ContextFile[] = [
    { name: "SKILL.md", text: clipText(skillMd, 24 * 1024) },
    { name: "BRIEF.md", text: clipText(briefMd, 120 * 1024) },
    { name: "CONTRACT.md", text: clipText(i.contract ? "# Style contract\n\n```json\n" + JSON.stringify(i.contract, null, 2) + "\n```\n" : "# Style contract\n\nNo contract: follow the skill.\n", 40 * 1024) },
    { name: "SPEC.json", text: JSON.stringify(spec, null, 2) + "\n" },
  ];
  return {
    mode: "hold",
    runId: i.runId,
    stage: "render",
    museRender: true,
    skill: { id: i.skillRef.id, version: i.skillRef.version, status: i.skillRef.status },
    project: i.project.slice(0, 120),
    prompt: RENDER_PROMPT,
    deliverable: `video.mp4, ${i.width}x${i.height} H.264 at ${i.fps} fps, about ${sec} s, captions burned in`,
    outputs: ["video.mp4"],
    context,
    inputs: [i.narration.assetId],
    inputFiles: [{ assetId: i.narration.assetId, name: `narration.${i.narration.ext}` }],
    timeoutSec: MUSE_RENDER_TIMEOUT_SEC,
  };
}

/** The first worker that installs agent skills and reports skill:<id>@<version> (0.17.0). */
export const MUSE_SKILL_WORKER_VERSION = "0.17.0";

export interface MuseSkillWorkerFacts extends MuseWorkerFacts {
  capabilities: readonly string[];
}

/**
 * Why Muse cannot render with this skill right now, or []. The render goes only to a worker that installed exactly
 * this skill version (from venstudio-styles, through the signed update). Pure.
 */
export function museRenderRefusals(o: {
  skill: { id: string; version: string } | null;
  packId: string;
  workers: readonly MuseSkillWorkerFacts[];
  now?: Date;
}): string[] {
  if (!o.skill) return [`The style ${o.packId} names no skill in venstudio-styles skills/, so Muse has nothing to render it with. Import the skill there first.`];
  const cap = `skill:${o.skill.id}@${o.skill.version}`;
  const now = (o.now ?? new Date()).getTime();
  const ready = o.workers.filter((w) => w.status === "active" && w.jobTypes.includes("agent-task"));
  if (ready.length === 0) return ["No Muse worker reports agent-task: set VENSTUDIO_AGENT_TASKS=1 in the hold cron line on Muse"];
  const current = ready.filter((w) => w.version && !versionBefore(w.version, MUSE_SKILL_WORKER_VERSION));
  if (current.length === 0) return [`Update the Muse worker to ${MUSE_SKILL_WORKER_VERSION} or later (older workers do not install skills)`];
  const withSkill = current.filter((w) => w.capabilities.includes(cap));
  if (withSkill.length === 0) return [`No Muse worker has /${o.skill.id}@${o.skill.version} installed yet; it arrives with the next signed update after the styles are vendored`];
  if (!withSkill.some((w) => w.lastSeenAt != null && now - new Date(w.lastSeenAt).getTime() < 75 * 60_000)) return [`The Muse worker with /${o.skill.id} has not contacted the portal in the last 75 min`];
  return [];
}
