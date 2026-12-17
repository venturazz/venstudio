import type { RuntimeReport } from "../../../../packages/protocol/src/index.ts";

/**
 * What keeps a worker's agent awake, as the claim reported it (worker 0.40.0+). The point of the type is one sentence:
 * a worker can be online, advertise every capability, and do nothing, because nothing starts its agent when a job
 * lands. Five of ten workers did exactly that in one batch, and the only place it showed was `crontab -l` on each VM.
 */
export function parseWorkerRuntimeStatus(raw: unknown): RuntimeReport | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Partial<RuntimeReport>;
  if (r.mode !== "hold" && r.mode !== "tick" && r.mode !== "daemon") return null;
  if (r.scheduler !== "systemd" && r.scheduler !== "cron" && r.scheduler !== "none") return null;
  if (typeof r.agentWake !== "boolean") return null;
  const mechanism = r.wakeMechanism;
  return {
    mode: r.mode,
    scheduler: r.scheduler,
    agentWake: r.agentWake,
    // A worker before 0.41.0 reports no mechanism. Leave it absent rather than defaulting it to "none": on those
    // fields "not reported" must not read as "nothing wakes this machine".
    ...(mechanism === "muse-hook" || mechanism === "command" || mechanism === "none" ? { wakeMechanism: mechanism } : {}),
    ...(typeof r.hookId === "string" || r.hookId === null ? { hookId: r.hookId ?? null } : {}),
    ...(typeof r.hookEnabled === "boolean" ? { hookEnabled: r.hookEnabled } : {}),
    ...(typeof r.lastHookPoll === "string" || r.lastHookPoll === null ? { lastHookPoll: r.lastHookPoll ?? null } : {}),
    ...(Number.isFinite(r.staleInboxTasks) ? { staleInboxTasks: Number(r.staleInboxTasks) } : {}),
    wakeLastAt: typeof r.wakeLastAt === "string" ? r.wakeLastAt : null,
    wakeLastError: typeof r.wakeLastError === "string" ? r.wakeLastError : null,
    waiting: Number.isFinite(r.waiting) ? Number(r.waiting) : 0,
  };
}

/**
 * The one line the Workers page shows when standby is broken, and "" when it is not. Names the missing piece and the
 * command that fixes it, because "worker online, nothing happens" is the failure owners cannot see.
 *
 * The first version of this asked only whether `app/agent-wake` existed, and so told every Muse VM that nothing started
 * its agent — the machines whose agents wake on their own hook. The mechanism is what gets judged now, and a hook that
 * this worker cannot watch being scheduled is not evidence of a fault: only a waiting task with no wake at all is.
 */
export function runtimeGapNote(status: RuntimeReport | null, opts: { agentEnabled: boolean }): string {
  if (!status) return "";
  const hook = status.wakeMechanism === "muse-hook";
  const none = status.wakeMechanism === "none" || (!status.wakeMechanism && !status.agentWake);
  if (status.waiting > 0 && none) {
    return `${status.waiting} task${status.waiting === 1 ? "" : "s"} waiting in inbox/ and no wake mechanism on this worker: install the hook (--inbox-hook) or pin a command (--agent-wake "<command that starts your agent>")`;
  }
  if (status.wakeLastError) return `the agent-wake command failed: ${status.wakeLastError}`;
  if (hook && status.waiting > 0 && !status.hookEnabled) {
    return `${status.waiting} task${status.waiting === 1 ? "" : "s"} waiting and no proof the hook runs: nothing this worker can see starts the agent`;
  }
  if (none && opts.agentEnabled) {
    return `no wake mechanism here: install the hook (--inbox-hook) so a waiting task starts the agent`;
  }
  if (status.scheduler === "none" && status.mode !== "daemon") {
    return "no scheduler runs this worker (no systemd unit, no crontab line): it will never claim on its own";
  }
  return "";
}

/**
 * Leftovers, said quietly. Folders from nights nobody woke have no DONE, no FAILED.json and no CANCELLED, so the hook
 * keeps skipping them and any count that includes them reads as an inbox in crisis. They are not a fault and they are
 * not work: they need retiring once, and this line is the only place that says so.
 */
export function staleInboxNote(status: RuntimeReport | null): string {
  const n = status?.staleInboxTasks ?? 0;
  if (n <= 0) return "";
  return `${n} stale inbox folder${n === 1 ? "" : "s"} (no DONE, FAILED or CANCELLED, untouched for over six hours): retire with agent-hooks/venstudio-inbox-archive.sh --write`;
}