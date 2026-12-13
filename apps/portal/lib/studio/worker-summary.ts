/**
 * One plain sentence per worker for the Workers page, pure. The page shows many details (capabilities, environments,
 * update state); this says first whether the worker is fine, what it is doing, whether it is up to date, and whether
 * anything on it is failing, so the owner does not have to read the details to know if they need to act.
 */
import type { Presence } from "../server/workers.ts";
import { compareVersions } from "../update-manifest.ts";

export type WorkerTone = "ok" | "info" | "warn" | "danger" | "neutral";

export interface WorkerSummaryInput {
  presence: Presence;
  /** active | draining | revoked */
  status: string;
  version: string | null;
  /** The version the portal serves. */
  latest: string;
  /** What it is running now: the job type's label, or null. */
  currentTask: string | null;
  runningCount: number;
  /** Environment states it reported. */
  environments: ReadonlyArray<{ status: string }>;
  hasRenderer: boolean;
}

export interface WorkerSummary {
  tone: WorkerTone;
  /** The state in plain words. */
  state: string;
  /** Short facts after it: version, environments. */
  facts: string[];
  /** What the owner should do, or "" when nothing. */
  action: string;
}

/** Pure. */
export function summarizeWorker(w: WorkerSummaryInput): WorkerSummary {
  if (w.status === "revoked") return { tone: "neutral", state: "Revoked. Its token no longer works.", facts: [], action: "" };
  const facts: string[] = [];
  if (w.version) {
    const c = compareVersions(w.version, w.latest);
    facts.push(Number.isNaN(c) ? `v${w.version}` : c >= 0 ? `v${w.version}, up to date` : `v${w.version}, behind v${w.latest}`);
  } else facts.push("version not reported yet");
  const failed = w.environments.filter((e) => e.status === "failed").length;
  const installing = w.environments.filter((e) => e.status === "installing").length;
  const ready = w.environments.filter((e) => e.status === "ready").length;
  // "unsupported" (worker 0.23.1+): skipped on this worker on purpose (it runs as root). Shown, never counted as failing.
  const skipped = w.environments.filter((e) => e.status === "unsupported").length;
  if (w.environments.length > 0) {
    facts.push(
      `environments: ${[ready ? `${ready} ready` : "", installing ? `${installing} installing` : "", failed ? `${failed} failing` : "", skipped ? `${skipped} skipped on this worker` : ""].filter(Boolean).join(", ")}`,
    );
  }
  if (!w.hasRenderer) facts.push("no Remotion renderer");
  let state: string;
  let tone: WorkerTone;
  let action = "";
  switch (w.presence) {
    case "working":
      tone = "info";
      state = w.currentTask ? `Working now: ${w.currentTask}${w.runningCount > 1 ? ` (+${w.runningCount - 1} more)` : ""}.` : "Working on a task now.";
      break;
    case "online":
      tone = "ok";
      state = "Online and free. It takes a new task within seconds.";
      break;
    case "sleeping":
      tone = "neutral";
      state = "Between hourly runs. Normal for a Muse worker; it comes back within the hour.";
      break;
    case "offline":
      tone = "danger";
      state = "Not reachable: it has missed its hourly runs.";
      action = "Send the run-now message below, or check that its hourly task is active.";
      break;
    default:
      tone = "warn";
      state = "Enrolled but never connected.";
      action = "Check the setup chat on the Muse account for errors.";
  }
  if (w.status === "draining") {
    state = `Draining: finishes what it has, takes nothing new. ${state}`;
    tone = "warn";
    action = action || "Press Resume to let it take tasks again.";
  }
  if (failed > 0 && tone !== "danger") {
    tone = "warn";
    action = action || "An environment is failing; the details below say which and why. The manual update repairs most.";
  }
  return { tone, state, facts, action };
}
