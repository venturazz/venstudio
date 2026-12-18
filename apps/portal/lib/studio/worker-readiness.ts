/**
 * Worker readiness, the pure half (0.43.0): what a worker proved, and what the portal is willing to call ready.
 *
 * The point of this module is that the portal does not take the worker's word for it. A worker sends evidence — the
 * renderer probes that passed, the Chromium it would draw with, the WebGL2 verdict, the wake it can see, and a refusal
 * it exercised — and the verdict is derived here. `state: "ready"` from a machine with no browser is a disagreement,
 * not a ready worker, and the disagreement is what the page shows.
 *
 * Three states, in the order an owner encounters them: `provisioning` (no report yet — installed, nothing proved),
 * `degraded` (a report, and something in it did not pass), `ready` (a report where every check passed).
 */
import type { ReadinessReport } from "@venstudio/protocol";

export const READINESS_STALE_MS = 26 * 60 * 60 * 1000;

export interface ReadinessBadge {
  state: "provisioning" | "ready" | "degraded";
  /** When the worker made the report, or null when there is none to date. */
  at: string | null;
  ageMs: number | null;
  /** Why it is not ready, in the order the installer would fix them: the worker's own reasons first. */
  reasons: string[];
  proved: string[];
  withheld: { capability: string; reason: string }[];
  browser: string | null;
  /** What starts the agent, in the worker's words. */
  wake: string | null;
  /** The newest synthetic inbox test the portal sent this worker, and where it stands. Null = none sent. */
  wakeTest: { status: string; wakeSec: number | null; byTarget?: boolean | null } | null;
}

const STATE_VALUES = ["ready", "degraded"] as const;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function str(value: unknown, max = 300): string | null {
  return typeof value === "string" && value.trim() ? value.slice(0, max) : null;
}

function strList(value: unknown, max = 40): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && Boolean(v)).slice(0, max) : [];
}

/**
 * A report the portal is willing to read. Junk is dropped rather than half-read: a worker that sends `{ state: "yes" }`
 * is a worker with no report, which is `provisioning` — not a ready worker with a typo.
 */
export function parseReadiness(raw: unknown): ReadinessReport | null {
  const value = typeof raw === "string" ? safeJson(raw) : raw;
  const r = asRecord(value);
  if (!r) return null;
  if (!STATE_VALUES.includes(r.state as (typeof STATE_VALUES)[number])) return null;
  if (!str(r.at)) return null;
  const render = asRecord(r.render);
  if (!render) return null;
  const wake = asRecord(r.wake);
  if (!wake) return null;
  return {
    state: r.state as ReadinessReport["state"],
    at: str(r.at, 40) as string,
    version: str(r.version, 40) ?? "",
    render: {
      browser: str(render.browser, 80),
      browserPath: str(render.browserPath, 400),
      webgl: (asRecord(render.webgl) as ReadinessReport["render"]["webgl"]) ?? null,
      withheld: (Array.isArray(render.withheld) ? render.withheld : [])
        .map((w) => asRecord(w))
        .filter((w): w is Record<string, unknown> => Boolean(w))
        .map((w) => ({ capability: str(w.capability, 80) ?? "unknown", reason: str(w.reason, 300) ?? "" }))
        .slice(0, 20),
      proved: strList(render.proved),
    },
    wake: {
      mechanism: (["muse-hook", "command", "none"] as const).includes(wake.mechanism as never)
        ? (wake.mechanism as ReadinessReport["wake"]["mechanism"])
        : "none",
      provedAt: str(wake.provedAt, 40),
      detail: str(wake.detail, 300),
    },
    refusal: {
      item: str(asRecord(r.refusal)?.item, 300) ?? "refusal path",
      ok: asRecord(r.refusal)?.ok === true ? true : asRecord(r.refusal)?.ok === false ? false : null,
      detail: str(asRecord(r.refusal)?.detail, 300),
    },
    reasons: strList(r.reasons, 20).map((line) => line.slice(0, 300)),
  };
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * The verdict: derived from the evidence, never from the label alone.
 *
 * `jobTypes` matters because a machine that takes agent tasks has a requirement the others do not: something must start
 * its agent. A worker that advertises `agent-task` with `wake.mechanism: "none"` is the five-timed-out-jobs failure, and
 * no report of its own can talk the portal out of calling that degraded.
 */
export function readinessBadge(input: {
  readiness: unknown;
  jobTypes?: string[];
  /**
   * The newest synthetic inbox test the portal sent this worker (the Muse test task on the Workers page). Wake is proved
   * by that test completing — the agent woke for it on its own, finished it, uploaded out/DONE and the portal acked it —
   * not by a hook being installed, declared or confirmed. The portal holds this fact; the worker cannot.
   * `byTarget: false` means another worker answered the test, which proves nothing about this one.
   */
  wakeTest?: { status: string; wakeSec: number | null; byTarget?: boolean | null } | null;
  now?: Date;
}): ReadinessBadge {
  const now = input.now ?? new Date();
  const wakeTest = input.wakeTest ?? null;
  const report = parseReadiness(input.readiness);
  const empty: ReadinessBadge = {
    state: "provisioning",
    at: null,
    ageMs: null,
    reasons: ["no readiness report yet: it is enrolled and calling claim, but nothing has been proved on the machine"],
    proved: [],
    withheld: [],
    browser: null,
    wake: null,
    wakeTest,
  };
  if (!report) return empty;

  const at = new Date(report.at);
  const ageMs = Number.isNaN(at.getTime()) ? null : Math.max(0, now.getTime() - at.getTime());
  const reasons = [...report.reasons];
  const takesAgentTasks = (input.jobTypes ?? []).includes("agent-task");

  // The disagreements. A report that says ready while its own evidence says otherwise is degraded, and the page says
  // which side it does not believe.
  if (!report.render.browser) reasons.push("the report says ready but names no browser: nothing to draw with");
  if (report.refusal.ok !== true) {
    reasons.push(
      report.refusal.ok === false
        ? `a job for an engine this worker does not have was not refused: ${report.refusal.detail ?? "no detail"}`
        : "the refusal path was never exercised: a browser fallback could run a job this worker cannot",
    );
  }
  if (report.render.proved.length === 0) reasons.push("no renderer passed its probe on this machine");
  if (takesAgentTasks) {
    const proved = wakeTest?.status === "succeeded" && wakeTest.byTarget !== false;
    if (report.wake.mechanism === "none") {
      reasons.push("it takes agent tasks but has no wake this worker can see, so no job would start");
    } else if (!proved) {
      // Consent (--inbox-confirmed), a written hook and a declared native hook are all claims. The only proof the portal
      // accepts is its own synthetic inbox test completing: the agent woke for it, finished it, uploaded out/DONE and
      // the portal acked that. The portal sends the test — an agent cannot send itself one — and the test is locked to
      // the worker it was sent to: one answered by another worker proves nothing about this one.
      reasons.push(
        wakeTest && wakeTest.status === "succeeded" && wakeTest.byTarget === false
          ? "the inbox test was answered by another worker, not this one: a test is proof only for the worker it was sent to"
          : wakeTest
            ? `the inbox test the portal sent is ${wakeTest.status}: wake is proved only when it wakes, finishes and the portal acks it`
            : "wake is not proved: no completed inbox test yet — send one with the Muse test on this page (a hook or --inbox-confirmed is not that proof)",
      );
    }
  }
  if (ageMs !== null && ageMs > READINESS_STALE_MS) {
    reasons.push(`its last report is ${Math.round(ageMs / 3_600_000)} h old: the machine has probably not started since`);
  }

  const unique = [...new Set(reasons)];
  return {
    state: unique.length === 0 && report.state === "ready" ? "ready" : "degraded",
    at: report.at,
    ageMs,
    reasons: unique,
    proved: report.render.proved,
    withheld: report.render.withheld,
    browser: report.render.browser,
    wake: report.wake.detail,
    wakeTest,
  };
}

/** One line for the Workers page: what the badge means, with the first reason when it is not ready. */
export function readinessLine(badge: ReadinessBadge): string {
  if (badge.state === "provisioning") return "provisioning: no readiness report yet";
  if (badge.state === "ready") {
    const test = badge.wakeTest?.status === "succeeded" ? "; inbox test passed" : "";
    return `ready: proved ${badge.proved.join(", ") || "nothing"}${badge.wake ? `; ${badge.wake}` : ""}${test}`;
  }
  return `degraded: ${badge.reasons[0] ?? "no reason given"}${badge.reasons.length > 1 ? ` (+${badge.reasons.length - 1} more)` : ""}`;
}