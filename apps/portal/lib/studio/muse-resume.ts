/**
 * Results and the ack, pure (docs/muse-bridge.md). An agent-task is done when the PORTAL accepted its result, not when
 * out/DONE appears on the Muse machine. The worker leaves out/.ack after the portal's complete call succeeded. A folder
 * with DONE and no .ack is a result the portal never confirmed: the worker looks at it when it starts and asks the
 * portal where the job stands.
 *
 * What the worker does with the answer is deliberately small. A job that is still running or queued under the same id
 * is picked up by the normal claim (the handler finds DONE and uploads at once), so nothing is needed. A job that was
 * superseded, failed or cancelled has a successor doing the work again, and accepting the old result late would race
 * the new one; the old folder is only reported ("done locally, not uploaded") and marked so it is not asked again.
 */


export interface LocalDoneFacts {
  status: string;
  supersededBy: string | null;
  workerIsOwner: boolean;
}

export type LocalDoneOutcome =
  | { kind: "pending"; message: string }
  | { kind: "accepted"; message: string }
  | { kind: "stale"; message: string };

/**
 * What the portal tells the worker, and writes on the timeline, about a folder that holds a result it never confirmed.
 * `accepted` means the portal already has the job as succeeded (the ack was lost, not the result): the worker may
 * write .ack. `pending` means the same job will be claimed again and the result goes up then. `stale` is the rest. Pure.
 */
export function decideLocalDone(f: LocalDoneFacts): LocalDoneOutcome {
  if (f.status === "succeeded") return { kind: "accepted", message: "The Muse machine had an unacknowledged copy of this result; the portal already has it." };
  if (f.status === "running" && f.workerIsOwner) return { kind: "pending", message: "The Muse machine has this result on disk; this task is running there and uploads it now." };
  if (f.status === "queued") return { kind: "pending", message: "The Muse machine has this result on disk; the task is queued again and will upload it when it is claimed." };
  const by = f.supersededBy ? ` The work was handed to ${f.supersededBy}, so this older result was not used.` : "";
  return { kind: "stale", message: `Done on the Muse machine but never uploaded (the task is ${f.status}).${by}` };
}
