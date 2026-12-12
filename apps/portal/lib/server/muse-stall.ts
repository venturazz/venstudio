import "server-only";
import { db } from "./db.ts";
import { env } from "./env.ts";
import { addJobEvent } from "./jobs.ts";
import { decideStall, stallThresholdMin, STALL_EVENT_PREFIX } from "../studio/muse-stall.ts";

/**
 * Writes a warning on every running Muse task that has been quiet too long (studio/muse-stall.ts has the rule). Reads
 * job events and writes at most one event per quiet spell. Cancels nothing. Called from the throttled recovery pass.
 */
export async function warnQuietMuseTasks(now: Date = new Date()): Promise<number> {
  const rows = await db()`
    SELECT j.id, j.payload,
      COALESCE((SELECT max(e.created_at) FROM job_events e WHERE e.job_id = j.id AND e.message NOT LIKE ${STALL_EVENT_PREFIX + "%"}), j.started_at) AS last_activity,
      (SELECT max(e.created_at) FROM job_events e WHERE e.job_id = j.id AND e.message LIKE ${STALL_EVENT_PREFIX + "%"}) AS last_warned
    FROM jobs j
    WHERE j.type = 'agent-task' AND j.status = 'running'
  `;
  const override = env().MUSE_STALL_MINUTES ?? null;
  let warned = 0;
  for (const r of rows) {
    const payload = typeof r.payload === "object" && r.payload !== null ? (r.payload as Record<string, unknown>) : {};
    const d = decideStall({
      lastActivityAt: r.last_activity ? new Date(r.last_activity as string | Date) : null,
      lastWarnedAt: r.last_warned ? new Date(r.last_warned as string | Date) : null,
      now,
      thresholdMin: stallThresholdMin(payload, override),
    });
    if (!d.warn) continue;
    await addJobEvent(String(r.id), "warn", d.message);
    warned++;
  }
  return warned;
}
