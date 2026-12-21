/**
 * The Muse connector checklist for one worker, pure (no database, no request). The Workers page shows it under "Muse
 * connector": plain-English steps that merge what the portal already knows about the worker's readiness
 * (studio/worker-readiness.ts) with the state of its connector keys, and ONE next action.
 *
 * Order matters: a worker that is not ready gets no jobs whatever the connector says, so a readiness problem is named
 * before the connector step. The connector itself has three honest states: no key, a key nobody has used yet, and a key
 * that has been used (the first call proves it works; Muse does not check a key when it is saved).
 */
import { CONNECTOR_RECENT_DAYS } from "./muse-connector.ts";
import { versionBefore } from "./muse-task.ts";

export type ConnectorStatus = "no-key" | "never-used" | "connected" | "idle";

export interface ChecklistInput {
  workerStatus: string;
  workerVersion: string | null;
  readinessState: "provisioning" | "ready" | "degraded";
  readinessReason: string | null;
  /** Keys that are not revoked, with when each was last used (null = never). */
  liveKeys: ReadonlyArray<{ lastUsedAt: Date | null }>;
  now: Date;
}

export interface ChecklistItem {
  label: string;
  done: boolean;
}

export interface ConnectorChecklist {
  status: ConnectorStatus;
  statusLabel: string;
  lastUsedAt: Date | null;
  items: ChecklistItem[];
  nextAction: string;
}

/** The newest use over all live keys, or null when none was used. Pure. */
export function newestUse(keys: ChecklistInput["liveKeys"]): Date | null {
  let best: Date | null = null;
  for (const k of keys) if (k.lastUsedAt && (!best || k.lastUsedAt.getTime() > best.getTime())) best = k.lastUsedAt;
  return best;
}

export function connectorStatus(keys: ChecklistInput["liveKeys"], now: Date): ConnectorStatus {
  if (keys.length === 0) return "no-key";
  const used = newestUse(keys);
  if (!used) return "never-used";
  return now.getTime() - used.getTime() <= CONNECTOR_RECENT_DAYS * 86_400_000 ? "connected" : "idle";
}

function ago(d: Date, now: Date): string {
  const min = Math.max(0, Math.round((now.getTime() - d.getTime()) / 60_000));
  if (min < 2) return "just now";
  if (min < 120) return `${min} min ago`;
  if (min < 48 * 60) return `${Math.round(min / 60)} h ago`;
  return `${Math.round(min / 1440)} days ago`;
}

export function connectorChecklist(i: ChecklistInput): ConnectorChecklist {
  const status = connectorStatus(i.liveKeys, i.now);
  const lastUsedAt = newestUse(i.liveKeys);
  const revoked = i.workerStatus === "revoked";
  const ready = i.readinessState === "ready";
  const oldWorker = i.workerVersion !== null && /^\d+\.\d+\.\d+$/.test(i.workerVersion) && versionBefore(i.workerVersion, "0.45.0");
  const statusLabel =
    status === "no-key" ? "No key yet"
    : status === "never-used" ? "Key created, never used"
    : status === "connected" ? `Connected, last used ${ago(lastUsedAt as Date, i.now)}`
    : `Key not used for over ${CONNECTOR_RECENT_DAYS} days (last ${ago(lastUsedAt as Date, i.now)})`;
  const items: ChecklistItem[] = [
    { label: "The worker is enrolled and not revoked", done: !revoked },
    { label: ready ? "The worker proved it is ready for jobs" : `The worker is not ready yet${i.readinessReason ? `: ${i.readinessReason}` : ""}`, done: ready },
    { label: "A connector key exists for this worker", done: i.liveKeys.length > 0 },
    { label: "Muse called whoami with the key at least once", done: lastUsedAt !== null },
    { label: oldWorker ? "The worker is 0.45.0 or newer, so its task file mentions the tools (older ones work, they just do not say so)" : "The worker's task file mentions the connector tools", done: !oldWorker },
  ];
  let nextAction: string;
  if (revoked) nextAction = "This worker is revoked. Enroll a new worker; its connector keys are gone.";
  else if (!ready) nextAction = `Get the worker ready first: ${i.readinessReason ?? "no readiness report yet"}.`;
  else if (status === "no-key") nextAction = "Create a connector key for this worker.";
  else if (status === "never-used") nextAction = "Add the custom connector in Muse with this worker's key, then ask Muse to call whoami.";
  else if (status === "idle") nextAction = "Ask Muse to call whoami to check the connector still works, or revoke the key if you no longer use it.";
  else nextAction = "Nothing to do. The connector works.";
  return { status, statusLabel, lastUsedAt, items, nextAction };
}
