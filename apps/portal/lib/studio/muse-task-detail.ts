import { TERMINAL_STATES, type FacadeState } from "./muse-facade.ts";
import { quietHint } from "./muse-tasks-view.ts";

/**
 * Pure shaping for the portal's Muse task pages: the Ask Muse form's fields into the muse_create_task arguments, the
 * words for each timeline event, and what the detail page offers at a given status (reply, cancel, the quiet hint).
 * No database and no React, so the rules have tests. Untrusted text (objectives, answers, Hermes replies) passes
 * through here unchanged and the pages render it as text.
 */

export const QUIET_TEXT = "Muse may be waiting in its own chat. Open the Muse chat and approve, or cancel this task.";

/** One item per non-empty line, trimmed. Pure. */
export function linesOf(raw: unknown): string[] {
  return typeof raw === "string"
    ? raw
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.length > 0)
    : [];
}

/**
 * The Ask Muse form's values as muse_create_task arguments. Empty optional fields are left out so the validator's
 * defaults apply. The validator (not this function) checks every value. Pure.
 */
export function createArgsFromForm(f: {
  requestId: string;
  type: string;
  objective: string;
  runId?: string;
  constraints?: string;
  deliverables?: string;
  acceptance?: string;
  readRun?: boolean;
  priority?: string;
}): Record<string, unknown> {
  const constraints = linesOf(f.constraints);
  const deliverables = linesOf(f.deliverables);
  const acceptance = linesOf(f.acceptance);
  return {
    request_id: f.requestId,
    type: f.type,
    objective: f.objective.trim(),
    ...(f.runId ? { run_id: f.runId } : {}),
    ...(constraints.length ? { constraints } : {}),
    ...(deliverables.length ? { deliverables } : {}),
    ...(acceptance.length ? { acceptance_criteria: acceptance } : {}),
    permissions: { read_run: f.readRun === true },
    ...(f.priority ? { priority: f.priority } : {}),
  };
}

/** The readable line for a task event on the timeline. Unknown kinds show as written. Pure. */
export function eventLabel(kind: string): string {
  switch (kind) {
    case "task.created":
      return "Task created";
    case "task.claimed":
      return "A worker picked it up";
    case "task.progress":
      return "Muse is working";
    case "task.needs_input":
      return "Muse needs an answer";
    case "task.blocked":
      return "Blocked";
    case "task.artifact.created":
      return "A file was added";
    case "task.verifying":
      return "Checking the result";
    case "task.done":
      return "Done";
    case "task.failed":
      return "Failed";
    case "task.timed_out":
      return "Timed out";
    case "task.cancel_requested":
      return "Cancel requested";
    case "task.cancelled":
      return "Cancelled";
    case "task.superseded":
      return "Replaced by a new attempt";
    case "task.replied":
      return "An answer was sent";
    case "task.hermes_asked":
      return "Muse asked Hermes";
    case "task.hermes_answered":
      return "Hermes answered";
    case "task.hermes_continued":
      return "Continued after Hermes answered";
    default:
      return kind;
  }
}

/** What the detail page offers for a task in this status. Reply only when Muse waits; cancel until it ends. Pure. */
export function taskActions(o: { status: FacadeState; canEdit: boolean }): { reply: boolean; cancel: boolean } {
  return {
    reply: o.canEdit && o.status === "needs_input",
    cancel: o.canEdit && !TERMINAL_STATES.has(o.status) && o.status !== "cancel_requested",
  };
}

/** The quiet-hint text for the detail page: the standard wording once a worker-held task has been quiet. Pure. */
export function detailQuietText(o: { status: FacadeState; lastProgressAt: Date | string | null; now?: Date }): { text: string; detail: string } | null {
  const detail = quietHint(o);
  return detail ? { text: QUIET_TEXT, detail } : null;
}

/** Bytes as a short size. Pure. */
export function sizeLabel(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** A new request id for one form render; the form keeps it in a hidden field so a double submit is one task. Pure given the uuid. */
export function formRequestId(uuid: string): string {
  return `portal-${uuid}`;
}
