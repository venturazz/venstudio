import type { FacadeState } from "./muse-facade.ts";

/**
 * What the portal's Muse Tasks page shows, as pure shaping (the reads are in server/muse-task-owner.ts). The page is
 * the owner's window on the same muse_tasks rows the agent door uses: a task an agent key made, or one the owner made.
 * Nothing here talks to the database, so the list rules (status filter, who created a task, the quiet hint) have tests.
 */

/** The filters the list offers: all, what is still moving, what waits for VEN, and each end state. */
export const TASK_FILTERS = ["all", "active", "needs_input", "done", "failed", "cancelled"] as const;
export type TaskFilter = (typeof TASK_FILTERS)[number];

const ACTIVE: ReadonlySet<FacadeState> = new Set<FacadeState>(["queued", "claimed", "working", "verifying", "blocked", "cancel_requested"]);
const FAILED: ReadonlySet<FacadeState> = new Set<FacadeState>(["failed", "timed_out"]);

/** A filter from a query string; anything unknown is "all". Pure. */
export function parseTaskFilter(raw: unknown): TaskFilter {
  return typeof raw === "string" && (TASK_FILTERS as readonly string[]).includes(raw) ? (raw as TaskFilter) : "all";
}

/** Whether a task with this status belongs under a filter. Superseded is an attempt, not a task state worth a filter. Pure. */
export function matchesFilter(status: FacadeState, filter: TaskFilter): boolean {
  switch (filter) {
    case "all":
      return true;
    case "active":
      return ACTIVE.has(status);
    case "needs_input":
    case "done":
    case "cancelled":
      return status === filter;
    case "failed":
      return FAILED.has(status);
  }
}

/** The label that says who made a task. The owner by name, an agent key by its name, otherwise unknown. Pure. */
export function createdByLabel(o: { userName?: string | null; keyName?: string | null }): string {
  if (o.userName) return `${o.userName} (portal)`;
  if (o.keyName) return `${o.keyName} (agent key)`;
  return "Unknown";
}

/** Minutes without progress before a claimed or working task gets the quiet hint. */
export const QUIET_MINUTES = 30;

/**
 * Whether to tell the owner that a task has been quiet. Only a task a worker holds (claimed, working) with no progress
 * for QUIET_MINUTES; queued is waiting for a worker and says so already, and an ended task needs no hint. The hint is
 * wording only: quiet is not failed. Pure.
 */
export function quietHint(o: { status: FacadeState; lastProgressAt: Date | string | null; now?: Date; minutes?: number }): string | null {
  if (o.status !== "claimed" && o.status !== "working") return null;
  if (!o.lastProgressAt) return null;
  const last = new Date(o.lastProgressAt).getTime();
  if (Number.isNaN(last)) return null;
  const minutes = o.minutes ?? QUIET_MINUTES;
  const idle = Math.floor(((o.now ?? new Date()).getTime() - last) / 60_000);
  if (idle < minutes) return null;
  return `No progress for ${idle} minutes. Muse may be busy with a long step; this is not a failure.`;
}

export interface TaskListInput {
  code: string;
  type: string;
  objective: string;
  status: FacadeState;
  message: string;
  attempt: number;
  runCode: string | null;
  createdAt: Date | string;
  updatedAt: Date | string;
  userName?: string | null;
  keyName?: string | null;
  lastProgressAt?: Date | string | null;
  hasResult: boolean;
}
export interface TaskListRow {
  code: string;
  type: string;
  title: string;
  status: FacadeState;
  message: string;
  attempt: number;
  runCode: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  hasResult: boolean;
  needsInput: boolean;
  quiet: string | null;
}

const iso = (v: Date | string) => (v instanceof Date ? v.toISOString() : v);

/** The first line of the objective, short enough for a table cell. Pure. */
export function taskTitle(objective: string, max = 100): string {
  const first = objective.trim().split(/\r?\n/, 1)[0] ?? "";
  return first.length > max ? `${first.slice(0, max - 1)}…` : first;
}

/** One row of the task list. Pure. */
export function taskListRow(t: TaskListInput, now: Date = new Date()): TaskListRow {
  return {
    code: t.code,
    type: t.type,
    title: taskTitle(t.objective),
    status: t.status,
    message: t.message,
    attempt: t.attempt,
    runCode: t.runCode,
    createdBy: createdByLabel(t),
    createdAt: iso(t.createdAt),
    updatedAt: iso(t.updatedAt),
    hasResult: t.hasResult,
    needsInput: t.status === "needs_input",
    quiet: quietHint({ status: t.status, lastProgressAt: t.lastProgressAt ?? t.updatedAt, now }),
  };
}

/** Rows under a filter, newest first, with the count of tasks that wait for VEN so the page can lead with them. Pure. */
export function shapeTaskList(tasks: readonly TaskListInput[], filter: TaskFilter, now: Date = new Date()): { rows: TaskListRow[]; waitingForYou: number; total: number } {
  const all = tasks.map((t) => taskListRow(t, now));
  const rows = all.filter((r) => matchesFilter(r.status, filter)).sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
  return { rows, waitingForYou: all.filter((r) => r.needsInput).length, total: all.length };
}
