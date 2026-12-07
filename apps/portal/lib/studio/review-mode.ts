/**
 * How much of a run the owner looks at, chosen once on New Video. Pure.
 *
 * The autonomy level of a channel, the always-reviewed stages of a workflow and the trial rule made a run stop for the
 * owner up to four times (idea, page, stills, video), even when every check passed. For an automated studio that is
 * the slowest part, and it says nothing the checks did not. A review mode replaces those stops with one rule:
 *
 *   - "steps": as before (the channel's level and the workflow decide);
 *   - "final": every step whose checks pass goes on by itself; the owner looks at the finished video only;
 *   - "none":  nothing waits for the owner when the checks pass; the run finishes on its own.
 *
 * In every mode a step whose checks fail is revised automatically first and goes to the owner only when it still fails,
 * and a block (a copyright claim, a retired template) always stops. A review mode never publishes: it decides whether
 * the owner is asked, not whether a video goes out.
 */
export type ReviewMode = "steps" | "final" | "none";
export const REVIEW_MODES: readonly ReviewMode[] = ["steps", "final", "none"];

export const REVIEW_MODE_LABEL: Record<ReviewMode, string> = {
  steps: "Every step",
  final: "Final video only",
  none: "Nothing (fully automatic)",
};

export const REVIEW_MODE_HINT: Record<ReviewMode, string> = {
  steps: "You approve the idea, the plan and the video, as the channel's settings say.",
  final: "Each step goes on by itself when its checks pass. You watch the finished video and approve it or send notes.",
  none: "The video is finished without you when every check passes. You are asked only when a check keeps failing.",
};

export function parseReviewMode(v: unknown): ReviewMode | undefined {
  return typeof v === "string" && (REVIEW_MODES as readonly string[]).includes(v) ? (v as ReviewMode) : undefined;
}

type Decision = { action: string; reason: string };

/**
 * The decision after the review mode: a passed step (or a passed final check in "none") is approved instead of asked.
 * Revisions and blocks are left as they are, and a failed check that is still asked stays with the owner.
 */
export function applyReviewMode<D extends Decision>(mode: ReviewMode | undefined, decision: D, o: { final: boolean; passed: boolean }): D {
  if (!mode || mode === "steps") return decision;
  if (decision.action !== "ask-owner" || !o.passed) return decision;
  if (!o.final) return { ...decision, action: "auto-approve", reason: `All checks passed; ${mode === "final" ? "you review the finished video only" : "nothing waits for you"}` };
  if (mode === "none") return { ...decision, action: "auto-approve", reason: "All checks passed; the run finishes without a review (research only, never published)" };
  return { ...decision, reason: "Review mode: you review the finished video only" };
}
