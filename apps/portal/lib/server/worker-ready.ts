import "server-only";
import { db } from "./db.ts";
import { readinessBadge, type ReadinessBadge } from "../studio/worker-readiness.ts";

/**
 * Readiness of one worker as the portal derives it: the worker's own report, plus the portal's own wake proof (its inbox
 * test completing on the worker it was sent to). Same verdict as the Workers page, so "ready" means one thing.
 */
export interface WorkerReadiness {
  id: string;
  name: string;
  badge: ReadinessBadge;
  ready: boolean;
  /** The portal's own wake proof: the newest inbox test, succeeded, answered by the worker it was sent to. */
  wakeProved: boolean;
  /** The first reason the portal gives when the worker is not ready, or null. */
  reason: string | null;
}

/** The newest inbox test of each worker, in the two facts the verdict needs: its status and who answered it. */
async function wakeTestFacts(): Promise<Map<string, { status: string; byTarget: boolean }>> {
  const rows = await db()`
    SELECT DISTINCT ON (preferred_worker_id) preferred_worker_id, status, worker_id
    FROM jobs
    WHERE type = 'agent-task' AND payload ? 'museTest' AND preferred_worker_id IS NOT NULL
    ORDER BY preferred_worker_id, created_at DESC
  `;
  const out = new Map<string, { status: string; byTarget: boolean }>();
  for (const r of rows) {
    out.set(String(r.preferred_worker_id), {
      status: String(r.status),
      byTarget: r.worker_id !== null && String(r.worker_id) === String(r.preferred_worker_id),
    });
  }
  return out;
}

/** The portal's wake proof for a badge: the newest test succeeded on the worker it was sent to. */
function wakeProved(badge: ReadinessBadge): boolean {
  return badge.wakeTest?.status === "succeeded" && badge.wakeTest.byTarget !== false;
}

/** Every worker that is not revoked, with its derived readiness. */
export async function listWorkerReadiness(): Promise<WorkerReadiness[]> {
  const rows = await db()`SELECT id, name, readiness, job_types FROM workers WHERE status <> 'revoked' ORDER BY name`;
  const tests = await wakeTestFacts();
  return rows.map((r) => {
    const t = tests.get(String(r.id)) ?? null;
    const badge = readinessBadge({
      readiness: r.readiness,
      jobTypes: Array.isArray(r.job_types) ? (r.job_types as string[]) : [],
      wakeTest: t ? { status: t.status, wakeSec: null, byTarget: t.byTarget } : null,
    });
    return { id: String(r.id), name: String(r.name), badge, ready: badge.state === "ready", wakeProved: wakeProved(badge), reason: badge.reasons[0] ?? null };
  });
}

/**
 * Whether this worker may take a job another worker was chosen for: only a ready worker may. A worker that has not
 * proved itself still claims the jobs addressed to it, and jobs addressed to nobody; it just does not take over.
 */
export async function workerIsReady(workerId: string): Promise<boolean> {
  const [w] = await db()`SELECT id, readiness, job_types FROM workers WHERE id = ${workerId}`;
  if (!w) return false;
  const [t] = await db()`
    SELECT status, worker_id FROM jobs
    WHERE type = 'agent-task' AND payload ? 'museTest' AND preferred_worker_id = ${workerId}
    ORDER BY created_at DESC LIMIT 1
  `;
  const badge = readinessBadge({
    readiness: w.readiness,
    jobTypes: Array.isArray(w.job_types) ? (w.job_types as string[]) : [],
    wakeTest: t ? { status: String(t.status), wakeSec: null, byTarget: String(t.worker_id ?? "") === String(w.id) } : null,
  });
  return badge.state === "ready";
}
