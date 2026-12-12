/**
 * Clone-on-retry for the Muse agent's task jobs, pure. The Muse side notices work by job id and does not take the same
 * id twice, so a task that goes back to the queue under its old id may never be started again. For the tasks a run
 * waits on (a thinking stage or a whole produce task) a retry is therefore a new job with a copy of the payload, and
 * the old job records `supersededBy`. A waiting stage follows that link (resolveSuccessor) and keeps waiting on the
 * new job. No database here: the server code in server/jobs.ts and server/muse-stages.ts calls these.
 */
import { isMuseThinkStage } from "./muse-stage.ts";
import { isFacadePayload } from "./muse-facade.ts";

/** Longest chain of retries a waiting stage follows. A job is retried at most max_attempts times, so this is a guard against a loop. */
export const MAX_SUCCESSOR_HOPS = 8;

/**
 * Whether a job is one whose retry is a clone: an agent-task that a run waits on as a thinking or produce task, or an
 * attempt of a Muse facade task (studio/muse-facade.ts), whose task row then follows the clone. Renders, picture work
 * orders and the owner's test task keep the plain requeue, which their own code relies on. Pure.
 */
export function clonesOnRetry(job: { type: string; payload: Record<string, unknown> }): boolean {
  if (job.type !== "agent-task" || job.payload.museRender === true) return false;
  return isMuseThinkStage(job.payload.museStage) || isFacadePayload(job.payload);
}

/** Whether a job that just failed or lost its lease would be requeued (and so is cloned instead). Pure. */
export function requeueWouldApply(j: { retryable: boolean; attempts: number; maxAttempts: number; cancelRequested: boolean }): boolean {
  return j.retryable && j.attempts < j.maxAttempts && !j.cancelRequested;
}

/** The payload of the clone: the same task, with where it came from. The worker ignores keys it does not know. Pure. */
export function clonePayload(payload: Record<string, unknown>, oldJobId: string): Record<string, unknown> {
  return { ...payload, retryOf: oldJobId };
}

/** The id a job's `result` names as its successor, or null. Pure. */
export function supersededBy(result: unknown): string | null {
  if (typeof result !== "object" || result === null || Array.isArray(result)) return null;
  const id = (result as Record<string, unknown>).supersededBy;
  return typeof id === "string" && id ? id : null;
}

/**
 * The job a waiting stage should look at: the end of the supersededBy chain that starts at `jobId`. `load` returns a
 * job's `result` (undefined when the job does not exist). A missing successor stops the walk at the last job that
 * exists, so the stage reports that job and not a vanished one. Pure apart from `load`.
 */
export async function resolveSuccessor(jobId: string, load: (id: string) => Promise<unknown | undefined>): Promise<string> {
  let current = jobId;
  const seen = new Set([jobId]);
  for (let hop = 0; hop < MAX_SUCCESSOR_HOPS; hop++) {
    const next = supersededBy(await load(current));
    if (!next || seen.has(next)) return current;
    if ((await load(next)) === undefined) return current;
    seen.add(next);
    current = next;
  }
  return current;
}

/**
 * What the lease reaper does with a Muse task it just put back in the queue when making the clone failed. A task a run
 * waits on must not go back under its old id (the Muse side may never start it again), so it is failed with a clear
 * error and the run sees the failure. Any other job keeps the plain requeue. Pure.
 */
export function cloneFailureOutcome(job: { type: string; payload: Record<string, unknown> }, reason: string): { action: "fail"; error: string } | { action: "requeue" } {
  if (!clonesOnRetry(job)) return { action: "requeue" };
  const short = reason.replace(/\s+/g, " ").trim().slice(0, 200) || "unknown error";
  return { action: "fail", error: `Worker stopped responding and a new attempt could not be created: ${short}` };
}
