/**
 * "What is happening now" for the top of a run page, pure (no database, no clock of its own).
 *
 * A run page used to answer this only by making the owner read every stage row. This turns what the page already loads
 * (run state, stages, the open review, a Hermes wait, the Muse task on the run and its job events) into five plain
 * things: what is happening, who is doing it, the latest note, anything in the way, and the one thing the owner should
 * do next (often: nothing).
 *
 * The Muse task's job events carry the notes. Three event shapes are read, all written by the worker or the portal as
 * plain text: "Muse agent: step 2 of 5: note" (progress, from out/PROGRESS.json or the studio bridge),
 * "Blocker [code]: message" (a blocker the agent flagged) and "No progress from the Muse agent for N min ..." (a quiet
 * task). Each is optional; without them the view still says who is working and what the job reports.
 */
import { reviewTitle, stageLabel, type ReviewKind } from "./review.ts";
import { isModelStage } from "./engine.ts";

export type NowTone = "info" | "ok" | "warn" | "danger" | "neutral";

export interface NowEvent {
  level: string;
  message: string;
  at: Date;
}

/** The Muse task that is queued or running for the run, with its newest events (oldest first). */
export interface NowMuse {
  status: "queued" | "running";
  workerName: string | null;
  /** The job's own message ("Claimed", "Muse agent: step 2 of 5: ..."). */
  message: string;
  events: readonly NowEvent[];
}

export interface NowInput {
  run: { state: string };
  stages: ReadonlyArray<{ stage: string; state: string; error: string | null }>;
  openReview: { kind: string; stage: string } | null;
  storyboardReady: boolean;
  /** The run page's own wait line when a stage waits for a busy Hermes, or "". */
  hermesWaitLine: string;
  muse: NowMuse | null;
}

export interface NowView {
  tone: NowTone;
  /** What is happening, in a short sentence. */
  headline: string;
  /** Who is doing it, or null when nobody is (finished, waiting for you). */
  who: string | null;
  /** The latest thing said about the work, or null. */
  progress: string | null;
  blockers: Array<{ code: string; message: string }>;
  warnings: string[];
  /** The one thing the owner should do. `href` is set when it is a link. */
  next: { text: string; href: string | null };
}

const BLOCKER_RE = /^Blocker \[([a-z][a-z0-9_-]{1,39})\]: (.+)$/s;
const STEP_PREFIX = "Muse agent: step ";
const QUIET_PREFIX = "No progress from the Muse agent";

/** A blocker event, or null. Same shape the studio bridge writes (docs/muse-bridge.md). Pure. */
export function parseBlockerEvent(message: string): { code: string; message: string } | null {
  const m = BLOCKER_RE.exec(message);
  return m ? { code: m[1] as string, message: (m[2] as string).slice(0, 500) } : null;
}

/** The note of a progress event ("writing the script"), or the whole step text when it has none; null for any other event. Pure. */
export function parseProgressEvent(message: string): string | null {
  if (!message.startsWith(STEP_PREFIX)) return null;
  return message.slice("Muse agent: ".length).slice(0, 300);
}

/** Blockers still in the way: a later progress step clears them, a repeat of one code counts once. Events oldest first. Pure. */
export function openBlockers(events: readonly NowEvent[]): Array<{ code: string; message: string }> {
  const open = new Map<string, { code: string; message: string }>();
  for (const e of events) {
    const b = parseBlockerEvent(e.message);
    if (b) {
      open.delete(b.code);
      open.set(b.code, b);
    } else if (e.message.startsWith(STEP_PREFIX)) {
      open.clear();
    }
  }
  return [...open.values()];
}

function latestProgress(muse: NowMuse): string | null {
  for (let i = muse.events.length - 1; i >= 0; i--) {
    const p = parseProgressEvent((muse.events[i] as NowEvent).message);
    if (p) return p;
  }
  const own = parseProgressEvent(muse.message);
  return own ?? (muse.message && muse.message !== "Claimed" ? muse.message.slice(0, 300) : null);
}

/** The quiet-task warning when it is the newest thing the task said, else null. Pure. */
function quietWarning(muse: NowMuse): string | null {
  const last = muse.events[muse.events.length - 1];
  return last && last.message.startsWith(QUIET_PREFIX) ? last.message.slice(0, 300) : null;
}

const NOTHING = (why: string) => ({ text: `Nothing to do. ${why}`, href: null });

/** The current stage of a running run: the first stage that is running or pending, else the last one. Pure. */
export function currentStageOf(stages: NowInput["stages"]): string {
  const live = stages.find((s) => s.state === "running" || s.state === "pending");
  return (live ?? stages[stages.length - 1])?.stage ?? "";
}

/** The five answers for the top of a run page. Pure. */
export function describeNow(i: NowInput): NowView {
  const base = { who: null, progress: null, blockers: [], warnings: [] as string[] };
  const failed = [...i.stages].reverse().find((s) => s.state === "failed");
  switch (i.run.state) {
    case "done":
      return { ...base, tone: "ok", headline: "Finished", next: { text: "Nothing to do. This run is complete.", href: null } };
    case "cancelled":
      return { ...base, tone: "neutral", headline: "Cancelled", next: { text: "Nothing to do. Start a new video from New video if you still want one.", href: null } };
    case "failed":
      return {
        ...base,
        tone: "danger",
        headline: failed ? `Stopped at ${stageLabel(failed.stage).toLowerCase()}` : "Stopped",
        progress: failed?.error ? failed.error.slice(0, 300) : null,
        next: i.openReview ? { text: `Open Review: ${reviewTitle(i.openReview.kind as ReviewKind, i.openReview.stage).toLowerCase()}.`, href: "/review" } : { text: "Read the reason above. Start a new video, with a clearer brief if the brief was the problem.", href: null },
      };
  }
  if (i.openReview || i.run.state === "waiting-human" || i.storyboardReady) {
    const text = i.openReview ? reviewTitle(i.openReview.kind as ReviewKind, i.openReview.stage) : i.storyboardReady ? "Approve the storyboard" : "Open Review to check";
    return { ...base, tone: "warn", headline: "Waiting for your decision", progress: text, next: { text: `Your turn: ${text.charAt(0).toLowerCase()}${text.slice(1)}.`, href: "/review" } };
  }
  const stage = currentStageOf(i.stages);
  const label = stage ? stageLabel(stage) : "Starting";
  if (i.muse) {
    const blockers = openBlockers(i.muse.events);
    const quiet = quietWarning(i.muse);
    const who = i.muse.workerName ? `Muse, on ${i.muse.workerName}` : "Muse";
    const warnings = quiet ? [quiet] : [];
    if (i.muse.status === "queued") {
      return { tone: warnings.length ? "warn" : "info", headline: `${label}: waiting for a Muse worker to pick it up`, who: "Muse", progress: null, blockers, warnings, next: NOTHING("Muse workers pick up tasks when they are online; the Workers page shows which are.") };
    }
    const next =
      blockers.length > 0
        ? { text: "Muse flagged a problem (above). It keeps working. If it needs a decision from you, cancel the run and start again with a clearer brief.", href: null }
        : NOTHING("You will be asked when something needs you.");
    return { tone: blockers.length > 0 || warnings.length > 0 ? "warn" : "info", headline: `${label}: Muse is working`, who, progress: latestProgress(i.muse), blockers, warnings, next };
  }
  if (i.hermesWaitLine) {
    return { ...base, tone: "info", headline: `${label}: waiting for Hermes`, who: "Hermes", progress: i.hermesWaitLine, next: NOTHING("Nothing failed; the step continues on its own.") };
  }
  const byHermes = stage !== "" && isModelStage(stage);
  return { ...base, tone: "info", headline: stage ? `${label}: in progress` : "Starting", who: byHermes ? "Hermes" : "The studio and a render worker", next: NOTHING("You will be asked when something needs you.") };
}
