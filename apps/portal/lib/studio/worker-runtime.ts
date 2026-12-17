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
  return {
    mode: r.mode,
    scheduler: r.scheduler,
    agentWake: r.agentWake,
    wakeLastAt: typeof r.wakeLastAt === "string" ? r.wakeLastAt : null,
    wakeLastError: typeof r.wakeLastError === "string" ? r.wakeLastError : null,
    waiting: Number.isFinite(r.waiting) ? Number(r.waiting) : 0,
  };
}

/**
 * The one line the Workers page shows when standby is broken, and "" when it is not. Names the missing piece and the
 * command that fixes it, because "worker online, nothing happens" is the failure owners cannot see.
 */
export function runtimeGapNote(status: RuntimeReport | null, opts: { agentEnabled: boolean }): string {
  if (!status) return "";
  if (status.waiting > 0 && !status.agentWake) {
    return `${status.waiting} task${status.waiting === 1 ? "" : "s"} waiting in inbox/ and no wake command on this machine: reinstall with --agent-wake "<command that starts your agent>" --inbox-confirmed`;
  }
  if (status.wakeLastError) return `the agent-wake command failed: ${status.wakeLastError}`;
  if (opts.agentEnabled && !status.agentWake) {
    return `nothing starts the agent here: reinstall with --systemd --agent-wake "<command that starts your agent>" --inbox-confirmed`;
  }
  if (status.scheduler === "none" && status.mode !== "daemon") {
    return "no scheduler runs this worker (no systemd unit, no crontab line): it will never claim on its own";
  }
  return "";
}