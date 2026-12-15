/**
 * Explains, in plain words, why a queued job has not started. Pure: the caller loads the job and workers.
 */
import { fullAgentReason, type AgentStatus } from "./studio/worker-agent-status.ts";
export interface JobForReasons {
  channelId?: string | null;
  type: string;
  capability: string;
  status: string;
  priority: number;
  preferredWorkerId: string | null;
  createdAt: Date;
  runAfter: Date;
}

export interface WorkerForReasons {
  id: string;
  name: string;
  status: string;
  version: string | null;
  capabilities: string[];
  jobTypes: string[];
  lastClaimAt: Date | null;
  /** The mode the worker last reported (hold/tick/daemon); Full Agent only runs in hold. */
  mode?: string | null;
  /** The Full Agent decision the worker last reported (worker 0.32.0+); null when it has not reported one. */
  agentStatus?: AgentStatus | null;
}

export interface ReasonOptions {
  now: Date;
  latestVersion: string;
  graceMinutes: number;
  urgentPriority: number;
  /** Job types older workers have always been able to run. */
  legacyJobTypes: string[];
}

export function queueReasons(job: JobForReasons, workers: WorkerForReasons[], opts: ReasonOptions): string[] {
  if (job.status !== "queued") return [];
  const reasons: string[] = [];
  if (job.runAfter.getTime() > opts.now.getTime()) {
    reasons.push(`Scheduled to retry at ${job.runAfter.toLocaleTimeString()}.`);
  }
  const live = workers.filter((w) => w.status !== "revoked");
  if (live.length === 0) {
    reasons.push("No worker is enrolled. Add one on the Workers page.");
    return reasons;
  }

  const home = live.find(w => w.id === job.preferredWorkerId && w.status === "active");
  const sourceOnly = job.capability === "muse-attach";
  const bypass = !sourceOnly && job.channelId && job.type === "agent-task" && home?.lastClaimAt &&
    (!home.jobTypes.includes(job.type) || !home.capabilities.includes(job.capability));
  const locked = home && !bypass && !sourceOnly && job.priority < opts.urgentPriority &&
    opts.now.getTime() - job.createdAt.getTime() < opts.graceMinutes * 60_000;
  if (bypass) reasons.push(`${home.name} cannot run this step. Any compatible worker may take it now; the channel home is unchanged.`);
  if (sourceOnly) reasons.push("Only the original worker can import an approved file, even for urgent jobs.");
  for (const w of live) {
    if ((sourceOnly || locked) && w.id !== job.preferredWorkerId) continue;
    if (w.status === "draining") {
      reasons.push(`${w.name} is draining, so it takes no new jobs. Resume it on the Workers page.`);
      continue;
    }
    if (!w.capabilities.includes(job.capability) && job.capability.startsWith("pack:")) {
      const [id, version] = job.capability.slice("pack:".length).split("@");
      const has = w.capabilities.filter((c) => c.startsWith(`pack:${id}@`)).map((c) => c.split("@")[1]);
      reasons.push(
        `${w.name} does not report the style pack ${id} ${version}${has.length ? ` (it has ${has.join(", ")})` : ""}. ` +
          `Workers 0.9.0 and later install style packs with their signed updates and report a pack once its renderer probe passes; check its update mode and version on the Workers page.`,
      );
      continue;
    }
    if (!w.capabilities.includes(job.capability)) {
      const reports = w.capabilities.length ? w.capabilities.join(", ") : "nothing yet";
      reasons.push(`${w.name} has no "${job.capability}" capability (it reports: ${reports}).`);
      continue;
    }
    const types = w.jobTypes.length ? w.jobTypes : opts.legacyJobTypes;
    if (!types.includes(job.type)) {
      // agent-task: name the one requirement that is unmet (mode, environment override, profile), not all three.
      if (job.type === "agent-task") {
        const why = fullAgentReason(w.name, w.mode ?? null, w.agentStatus ?? null);
        if (why) {
          reasons.push(`${w.name} (v${w.version ?? "unknown"}) can't run "agent-task" yet. ${why}`);
          continue;
        }
      }
      const hint = job.type === "agent-task" ? "Check hold mode, the Full Agent opt-in and the inbox hook on Workers."
        : w.version === opts.latestVersion ? "Check the worker configuration and probes." : `Update it to v${opts.latestVersion} on the Workers page.`;
      reasons.push(`${w.name} (v${w.version ?? "unknown"}) can't run "${job.type}" yet. ${hint}`);
      continue;
    }
    const minutesSinceClaim = w.lastClaimAt ? (opts.now.getTime() - w.lastClaimAt.getTime()) / 60_000 : Infinity;
    if (minutesSinceClaim > 10) {
      const when = w.lastClaimAt ? `since ${w.lastClaimAt.toLocaleTimeString()}` : "yet";
      reasons.push(`${w.name} hasn't asked for work ${when}. It is probably asleep: run its scheduled task or send the run-now message.`);
    } else {
      reasons.push(`${w.name} is asking for work and should take this job within about a minute.`);
    }
  }

  if (locked) {
    const waited = (opts.now.getTime() - job.createdAt.getTime()) / 60_000;
    if (waited < opts.graceMinutes) {
      const left = Math.ceil(opts.graceMinutes - waited);
      reasons.push(`Waiting up to ${left} more minutes for its home worker. Urgent jobs skip this wait, and so does a home worker that has gone quiet.`);
    }
  }
  return reasons;
}
