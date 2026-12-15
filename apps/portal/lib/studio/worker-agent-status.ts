/**
 * The worker's Full Agent decision, as reported in a claim (worker 0.32.0+), and the plain-words reason `agent-task` is
 * not advertised. Pure: no DB, no server-only imports, so both the Workers page and the queue explanations can use it.
 */
export interface AgentStatus {
  /** What the worker's `agent-profile` file holds, or null when the file is absent or names something else. */
  profile: "muse-full" | "standard" | null;
  /** The operator's `VENSTUDIO_AGENT_TASKS`, or null when it is unset. When set (even to "0") it overrides the file. */
  override: string | null;
  /** The effective decision: what actually gates `agent-task` and the muse/hermes/skill capabilities. */
  enabled: boolean;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Read a stored `workers.agent_status` value. Tolerates the JSON-string-in-jsonb shape an early claim could leave
 * behind, and returns null for anything that is not a well-formed report, so a bad row reads as "not reported".
 */
export function parseWorkerAgentStatus(input: unknown): AgentStatus | null {
  let raw = input;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!isRecord(raw)) return null;
  const profile = raw.profile;
  const override = raw.override;
  if (!(profile === null || profile === "muse-full" || profile === "standard")) return null;
  if (!(override === null || typeof override === "string")) return null;
  if (typeof raw.enabled !== "boolean") return null;
  return { profile, override: typeof override === "string" ? override.slice(0, 16) : null, enabled: raw.enabled };
}

/**
 * Why `agent-task` is not advertised on this worker, in the order the requirements are checked, or null when the report
 * says Full Agent is on. `mode` is the worker's own reported mode (`workers.mode`). Pure.
 */
export function fullAgentReason(name: string, mode: string | null, agent: AgentStatus | null): string | null {
  if (mode !== "hold") {
    return `${name} runs in ${mode ?? "an unknown"} mode; Full Agent needs hold mode. Point its schedule at run.sh hold.`;
  }
  if (!agent) {
    return `${name} has not reported its Full Agent profile yet (worker 0.32.0+ reports it). Wait for its next hold, or update it.`;
  }
  if (agent.enabled) return null;
  if (agent.override !== null) {
    return `${name} has VENSTUDIO_AGENT_TASKS=${agent.override} in its environment, which overrides the profile file. Remove it from the hold schedule.`;
  }
  if (agent.profile !== "muse-full") {
    return `${name} has no "muse-full" profile on its VM. Run as the worker account: run.sh profile --set muse-full --inbox-confirmed`;
  }
  return `${name} reports agent-task off even though its mode, profile and environment look right; check its worker log.`;
}
