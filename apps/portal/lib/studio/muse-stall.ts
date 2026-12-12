/**
 * When has a Muse agent task been quiet too long? Pure: no database, no clock of its own.
 *
 * A task that is running but has produced no job event for a while (no progress, no blocker, no worker message) gets a
 * warning on the job and the run page. Nothing is cancelled or retried here: the lease and the task's own timeout still
 * decide that. This only makes a silent task visible (docs/muse-bridge.md, "Quiet tasks").
 *
 * How long is too long depends on the task. A thinking stage is short. A page that is built and measured takes longer
 * between notes, a produce task longer still, and a render can be quiet for an hour. The numbers are generous on
 * purpose: Muse wakes through a hook that looks every 60 s and waking itself takes minutes.
 */
/** Start of the warning message. The server finds earlier warnings by it, so one quiet spell warns once. */
export const STALL_EVENT_PREFIX = "No progress from the Muse agent";

export const STALL_MINUTES = { default: 15, page: 30, produce: 60, render: 90 } as const;

/** Minutes of silence before a warning, by what the task is. `override` (MUSE_STALL_MINUTES) replaces all of them. Pure. */
export function stallThresholdMin(payload: Record<string, unknown>, override?: number | null): number {
  if (typeof override === "number" && Number.isFinite(override) && override >= 1) return Math.floor(override);
  if (payload.stage === "render" || payload.museRender === true) return STALL_MINUTES.render;
  if (payload.produce === true) return STALL_MINUTES.produce;
  if (payload.stage === "html-design") return STALL_MINUTES.page;
  // A Muse facade task (stage "facade") is thinking work like a stage, so it gets the thinking threshold too.
  return STALL_MINUTES.default;
}

export interface StallFacts {
  /** The last job event that is not a stall warning, or when the job started when it has none. */
  lastActivityAt: Date | null;
  /** The last stall warning already written for this job. */
  lastWarnedAt: Date | null;
  now: Date;
  thresholdMin: number;
}

export type StallDecision = { warn: false } | { warn: true; quietMin: number; message: string };

/** Warn when the quiet time passed the threshold and no warning has been written since the last sign of life. Pure. */
export function decideStall(f: StallFacts): StallDecision {
  if (!f.lastActivityAt) return { warn: false };
  const quietMs = f.now.getTime() - f.lastActivityAt.getTime();
  if (quietMs < f.thresholdMin * 60_000) return { warn: false };
  if (f.lastWarnedAt && f.lastWarnedAt.getTime() >= f.lastActivityAt.getTime()) return { warn: false };
  const quietMin = Math.floor(quietMs / 60_000);
  return { warn: true, quietMin, message: `${STALL_EVENT_PREFIX} for ${quietMin} min (no step, no blocker). It may still be working. If this goes on, check the Muse machine or retry the task.` };
}
