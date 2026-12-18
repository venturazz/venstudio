import "server-only";
import type { Capability, ClaimedJob, JobType } from "@venstudio/protocol";
import type { Sql, TransactionSql } from "postgres";
import { db } from "./db.ts";
import { cloneFailureOutcome, clonePayload, clonesOnRetry, requeueWouldApply, supersededBy } from "../studio/muse-retry.ts";
import { facadeCloneRefusal, isFacadePayload } from "../studio/muse-facade.ts";
import { payloadForWorker } from "../studio/run-workspace.ts";
import { workerIsReady } from "./worker-ready.ts";

/** Lease length. A worker must heartbeat within this window or the job is requeued. */
export const LEASE_SECONDS = 120;
export const HEARTBEAT_SECONDS = 30;
/**
 * A job for a channel waits this long for the channel's home worker before any idle worker may take it.
 * Hourly Muse wakes + margin.
 */
export const HOME_WORKER_GRACE_MINUTES = 75;
/**
 * A home worker silent for longer than this is asleep, not busy, so its channel's work stops being held for it. Every
 * authenticated worker call refreshes `last_seen_at` (heartbeats every 30 s included), and a hold run's quiet gap is
 * about a minute, so five minutes of silence is a worker that is not there — waiting the full grace on it strands the
 * job on a sleeping VM while idle workers sit unused.
 */
export const HOME_WORKER_AWAKE_MINUTES = 5;
/** Jobs at or above this priority skip the home-worker wait: the first free worker takes them. */
export const URGENT_PRIORITY = 10;

export const JOB_TYPES: Record<JobType, { capability: Capability; label: string; description: string }> = {
  echo: {
    capability: "echo",
    label: "Echo (connectivity test)",
    description: "Worker reports back its environment. Needs nothing installed.",
  },
  "smoke-test": {
    capability: "ffmpeg",
    label: "Render smoke test",
    description: "Renders a 5-second 1080x1920 test clip with ffmpeg and uploads it. Measures render speed.",
  },
  "render-preview": {
    capability: "ffmpeg",
    label: "Test render (placeholder cards)",
    description: "Renders a short test video from a production plan: text cards and a test tone. Checks the whole render path.",
  },
  "analyze-video": {
    capability: "ffmpeg",
    label: "Analyze reference video",
    description: "Finds cuts, pacing, hook timing and loudness. Study only: nothing from the video is copied.",
  },
  "qc-video": {
    capability: "ffmpeg",
    label: "Quality check a video",
    description: "Measures a finished video: size, length, loudness, black frames, silence and frozen frames. Changes nothing.",
  },
  tts: {
    capability: "tts-kokoro",
    label: "Narration (Kokoro voice)",
    description: "Turns a script into a spoken narration file with Kokoro. Only a worker that can reach Kokoro takes it.",
  },
  "render-video": {
    capability: "ffmpeg",
    label: "Render the video",
    description: "Builds the finished video from the shot images, the narration and captions, and sets the loudness.",
  },
  "preview-frames": {
    capability: "preview-frames",
    label: "Still frames of a page",
    description: "Takes a few still frames of an html-capture page with a run's props, before the voice and the render, so the owner can check the look. Worker 0.11.0 or later.",
  },
  "fetch-asset": {
    capability: "echo",
    label: "Fetch a public-domain file",
    description: "Downloads one CC0 or public-domain image or audio file from an approved site and checks that it is what it says.",
  },
  "agent-task": {
    capability: "echo",
    label: "Muse agent task",
    description:
      "Asks the agent on a Muse machine to make a file, through its inbox (TASK.md plus the context files). Off unless the owner sets MUSE_AGENT_TASKS=1; waking the agent takes minutes.",
  },
};

export async function createJob(input: {
  type: JobType;
  payload?: Record<string, unknown>;
  channelId?: string | null;
  priority?: number;
  /** Null for jobs the engine creates on its own. */
  createdBy: string | null;
  /** Overrides the type's capability, e.g. a render-video job for an engine that needs more than ffmpeg. */
  capability?: Capability;
  /** The worker that should take it (default: the channel's home worker). Unless locked, urgent jobs any worker may. */
  preferredWorkerId?: string | null;
  /** Lock the job to the preferred worker: no priority, grace window or incompatible home bypasses the lock. */
  locked?: boolean;
}) {
  const def = JOB_TYPES[input.type];
  const capability: Capability = input.capability ?? def.capability;
  const sql = db();
  const payload = JSON.stringify(input.payload ?? {});
  const [job] = await sql`
    INSERT INTO jobs (type, capability, payload, channel_id, preferred_worker_id, priority, created_by, worker_locked)
    VALUES (
      ${input.type}, ${capability}, ${payload}::text::jsonb,
      ${input.channelId ?? null},
      COALESCE(${input.preferredWorkerId ?? null}::uuid, (SELECT home_worker_id FROM channels WHERE id = ${input.channelId ?? null})),
      ${input.priority ?? 0}, ${input.createdBy},
      -- A lock is a property of the work, not of the caller's intent: an inbox test belongs to the worker it was sent
      -- to, and a channel's job belongs to the channel's home worker — but only when that home worker is what the job
      -- inherited. An explicit pin (the machine that drew the approved stills) is a routing preference, not the
      -- channel's agent, and keeps its urgent failover.
      ${input.locked === true}::boolean
        OR (${payload}::text::jsonb ? 'museTest')
        OR (${input.channelId ?? null}::uuid IS NOT NULL AND ${input.preferredWorkerId ?? null}::uuid IS NULL
            AND (SELECT home_worker_id FROM channels WHERE id = ${input.channelId ?? null}) IS NOT NULL)
    )
    RETURNING id
  `;
  await addJobEvent(job.id, "info", `Job created (${input.type})`);
  return job.id as string;
}

export async function addJobEvent(jobId: string, level: "info" | "warn" | "error", message: string) {
  await db()`INSERT INTO job_events (job_id, level, message) VALUES (${jobId}, ${level}, ${message.slice(0, 2000)})`;
}

type JobTx = Sql | TransactionSql;

/** The fields of a job row that supersedeWithClone copies. Rows are mapped field by field. */
interface CloneSource {
  id: string;
  capability: string;
  priority: number;
  payload: Record<string, unknown>;
  channel_id: string | null;
  preferred_worker_id: string | null;
  worker_locked: boolean;
  attempts: number;
  max_attempts: number;
  created_by: string | null;
}

function toCloneSource(r: Record<string, unknown>): CloneSource {
  return {
    id: r.id as string,
    capability: r.capability as string,
    priority: r.priority as number,
    payload: r.payload as Record<string, unknown>,
    channel_id: (r.channel_id as string | null) ?? null,
    preferred_worker_id: (r.preferred_worker_id as string | null) ?? null,
    worker_locked: r.worker_locked === true,
    attempts: r.attempts as number,
    max_attempts: r.max_attempts as number,
    created_by: (r.created_by as string | null) ?? null,
  };
}

/**
 * Retries a Muse task as a new job (studio/muse-retry.ts): copies the payload and the attempt count (so max_attempts
 * still bounds the chain), and points the old job at it with result.supersededBy. `closeOld` also cancels the old job;
 * a manual retry of a job that is already final leaves its status as it was. Returns the new job id.
 */
async function supersedeWithClone(
  tx: JobTx,
  old: CloneSource,
  o: { closeOld: boolean; runAfterSec: number },
): Promise<string> {
  const [n] = await tx`
    INSERT INTO jobs (type, capability, priority, payload, channel_id, preferred_worker_id, worker_locked, attempts, max_attempts, run_after, created_by, message)
    VALUES ('agent-task', ${old.capability}, ${old.priority}, ${JSON.stringify(clonePayload(old.payload, old.id))}::text::jsonb,
      ${old.channel_id}, ${old.preferred_worker_id}, ${old.worker_locked}, ${o.closeOld ? old.attempts : 0}, ${old.max_attempts},
      now() + make_interval(secs => ${o.runAfterSec}), ${old.created_by}, 'Retry of an earlier attempt')
    RETURNING id
  `;
  const link = JSON.stringify({ supersededBy: n.id });
  if (o.closeOld) {
    await tx`
      UPDATE jobs SET status = 'cancelled', finished_at = now(), worker_id = NULL, lease_expires_at = NULL, cancel_requested = false,
        result = COALESCE(result, '{}'::jsonb) || ${link}::text::jsonb
      WHERE id = ${old.id}
    `;
  } else {
    await tx`UPDATE jobs SET result = COALESCE(result, '{}'::jsonb) || ${link}::text::jsonb WHERE id = ${old.id}`;
  }
  if (isFacadePayload(old.payload)) {
    // A Muse facade task follows its attempt to the clone, in the same transaction. Only when the task still points at
    // the old job; a read that follows supersededBy (server/muse-facade.ts syncTask) covers anything this misses.
    const taskId = String(old.payload.facadeTaskId);
    const moved = await tx`UPDATE muse_tasks SET current_job_id = ${n.id}, updated_at = now() WHERE id = ${taskId} AND current_job_id = ${old.id} RETURNING id`;
    if (moved.length > 0) {
      await tx`
        INSERT INTO muse_task_events (task_id, kind, job_id, detail)
        VALUES (${taskId}, 'task.superseded', ${old.id}, ${JSON.stringify({ from: old.id, to: String(n.id), reason: "retry" })}::text::jsonb)
      `;
    }
  }
  return String(n.id);
}

/**
 * Why a facade job must not get a clone (studio/muse-facade.ts facadeCloneRefusal), read under the task row's lock in
 * the caller's transaction; null for any other job, and for a facade job whose task still follows it.
 */
async function facadeCloneBlock(tx: JobTx, j: Record<string, unknown>): Promise<string | null> {
  const payload = j.payload as Record<string, unknown>;
  if (!isFacadePayload(payload)) return null;
  const [t] = await tx`SELECT status, cancel_requested, current_job_id FROM muse_tasks WHERE id = ${String(payload.facadeTaskId)}::uuid FOR UPDATE`;
  return facadeCloneRefusal(
    t ? { status: String(t.status), cancelRequested: t.cancel_requested === true, currentJobId: (t.current_job_id as string | null) ?? null } : null,
    { id: String(j.id), cancelRequested: j.cancel_requested === true },
  );
}

/**
 * failJob for a retryable Muse task: a clone instead of a requeue. Null when this job is not one (or would not be
 * requeued), and the plain path runs.
 */
async function cloneOnFail(jobId: string, workerId: string, error: string): Promise<boolean | null> {
  const done = await db().begin(async (tx) => {
    const [j] = await tx`SELECT * FROM jobs WHERE id = ${jobId} AND worker_id = ${workerId} AND status = 'running' FOR UPDATE`;
    if (!j || !clonesOnRetry({ type: j.type, payload: j.payload }) || !requeueWouldApply({ retryable: true, attempts: j.attempts, maxAttempts: j.max_attempts, cancelRequested: j.cancel_requested })) return null;
    // A facade job whose task was cancelled (or moved on) gets no clone. Marked cancel_requested so the plain path
    // below closes it as cancelled instead of requeueing it for nobody, as the reaper does.
    if (await facadeCloneBlock(tx, j)) {
      await tx`UPDATE jobs SET cancel_requested = true WHERE id = ${jobId}`;
      return null;
    }
    const newId = await supersedeWithClone(tx, toCloneSource(j), { closeOld: true, runAfterSec: 60 * j.attempts });
    await tx`UPDATE jobs SET error = ${error.slice(0, 4000)} WHERE id = ${jobId}`;
    return newId;
  });
  if (!done) return null;
  await addJobEvent(jobId, "error", `${error.slice(0, 1000)} -> superseded by ${done}`);
  await addJobEvent(done, "info", `Retry of ${jobId}`);
  return true;
}

/**
 * Replaces a job the reaper just requeued by a clone. Skipped when a worker already claimed it: then it runs as it was.
 * A facade job whose task was cancelled (or moved on) is cancelled instead: a clone or a requeue would run for nobody.
 */
async function cloneRequeued(jobId: string): Promise<{ cloned: string } | { cancelled: string } | null> {
  return db().begin(async (tx) => {
    const [j] = await tx`SELECT * FROM jobs WHERE id = ${jobId} AND status = 'queued' FOR UPDATE`;
    if (!j) return null;
    const refusal = await facadeCloneBlock(tx, j);
    if (refusal) {
      await tx`UPDATE jobs SET status = 'cancelled', finished_at = now(), cancel_requested = true WHERE id = ${jobId}`;
      return { cancelled: refusal };
    }
    return { cloned: await supersedeWithClone(tx, toCloneSource(j), { closeOld: true, runAfterSec: 0 }) };
  });
}

/**
 * Requeue (or fail) running jobs whose lease expired. Cheap; called on every claim and dashboard load,
 * so no separate scheduler process is needed.
 */
export async function reapExpiredLeases() {
  const sql = db();
  const rows = await sql`
    UPDATE jobs SET
      status = CASE WHEN attempts >= max_attempts THEN 'failed' ELSE 'queued' END,
      error = CASE WHEN attempts >= max_attempts THEN 'Worker stopped responding (lease expired)' ELSE error END,
      finished_at = CASE WHEN attempts >= max_attempts THEN now() ELSE NULL END,
      worker_id = NULL,
      lease_expires_at = NULL
    WHERE status = 'running' AND lease_expires_at < now()
    RETURNING id, status, type, payload
  `;
  const failedIds = new Set<string>();
  for (const r of rows) {
    if (r.status === "failed") {
      failedIds.add(r.id);
      await addJobEvent(r.id, "warn", "Lease expired; out of attempts");
      continue;
    }
    const job = { type: r.type as string, payload: r.payload as Record<string, unknown> };
    if (!clonesOnRetry(job)) {
      await addJobEvent(r.id, "warn", "Lease expired; requeued");
      continue;
    }
    // A Muse task that went back to the queue is cloned (studio/muse-retry.ts); the clone is the one a worker takes.
    try {
      const cloned = await cloneRequeued(r.id);
      await addJobEvent(
        r.id,
        "warn",
        cloned && "cloned" in cloned ? `Lease expired; superseded by ${cloned.cloned}` : cloned ? `Lease expired; cancelled, not retried: ${cloned.cancelled}` : "Lease expired; requeued",
      );
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      console.error("reaper could not clone job", r.id, reason);
      const outcome = cloneFailureOutcome(job, reason);
      if (outcome.action === "fail") {
        // Not back under the old id: the Muse side may never start it again. Fail it so the run sees the failure.
        const failed = await sql`
          UPDATE jobs SET status = 'failed', error = ${outcome.error}, finished_at = now()
          WHERE id = ${r.id} AND status = 'queued' RETURNING id
        `.catch((e: unknown) => {
          console.error("reaper could not fail job", r.id, e instanceof Error ? e.message : String(e));
          return [];
        });
        if (failed.length > 0) failedIds.add(r.id);
        await addJobEvent(r.id, "warn", failed.length > 0 ? `Lease expired; clone failed (${reason.slice(0, 200)}); job failed` : `Lease expired; clone failed (${reason.slice(0, 200)}); requeued`);
      } else {
        await addJobEvent(r.id, "warn", `Lease expired; clone failed (${reason.slice(0, 200)}); requeued`);
      }
    }
  }
  if (failedIds.size > 0) {
    // A job that ran out of attempts never reaches the fail route; write its QC report now. Dynamic import
    // because pipeline.ts imports this module. reconcileQcReports never throws.
    // The dynamic import and the reconcile are guarded: a failure here must never break claimJob. The next
    // reaper pass or dashboard load retries the reconcile.
    try {
      const { reconcileQcReports } = await import("./pipeline.ts");
      await reconcileQcReports();
    } catch (err) {
      console.error("reconcileQcReports failed after lease reap", err);
    }
  }
  return rows.length;
}

export async function claimJob(workerId: string, capabilities: Capability[], jobTypes: string[]): Promise<ClaimedJob | null> {
  const known = Object.keys(JOB_TYPES);
  const types = jobTypes.filter((t) => known.includes(t));
  await reapExpiredLeases();
  const sql = db();
  // A worker that has not proved itself ready still claims the jobs addressed to it, and jobs addressed to nobody; it
  // may not take over a job another worker was chosen for (the claim below allows that only for a ready worker).
  const ready = await workerIsReady(workerId);
  const rows = await sql.begin(async (tx) => {
    return tx`
      WITH next AS (
        SELECT j.id FROM jobs j
        WHERE j.status = 'queued'
          AND j.run_after <= now()
          AND j.capability = ANY(${capabilities}::text[])
          AND (NOT (j.payload ? 'assetLock') OR ${capabilities.includes("asset-lock-v1")})
          AND j.type = ANY(${types}::text[])
          AND (j.capability <> 'muse-attach' OR j.preferred_worker_id = ${workerId})
          AND (
            -- Locked: an inbox test belongs to the worker it was sent to, a channel's job to its home worker. Nothing
            -- bypasses the lock until an owner releases it (takeover_at), not urgency, not the grace window, not an
            -- incompatible home.
            (j.worker_locked OR j.payload ? 'museTest')
              AND (j.preferred_worker_id IS NULL OR j.preferred_worker_id = ${workerId} OR j.takeover_at IS NOT NULL)
            OR
            -- Unlocked: the worker chosen for it first, then any ready worker, then the old emergency bypasses.
            NOT (j.worker_locked OR j.payload ? 'museTest')
              AND (
                j.preferred_worker_id IS NULL
                OR j.preferred_worker_id = ${workerId}
                OR ${ready}::boolean
                -- Only a channel's production agent stages may bypass an incompatible home.
                -- Unknown (never claimed) is not evidence of incompatibility. Never relax source-bound imports.
                OR (j.channel_id IS NOT NULL AND j.type = 'agent-task' AND j.capability <> 'muse-attach'
                    AND EXISTS (SELECT 1 FROM workers h WHERE h.id = j.preferred_worker_id
                      AND h.last_claim_at IS NOT NULL
                      AND (NOT (j.type = ANY(h.job_types)) OR NOT (j.capability = ANY(h.capabilities)))))
                OR j.priority >= ${URGENT_PRIORITY}
                OR j.created_at < now() - make_interval(mins => ${HOME_WORKER_GRACE_MINUTES})
                OR NOT EXISTS (SELECT 1 FROM workers w WHERE w.id = j.preferred_worker_id AND w.status = 'active'
                  AND w.last_seen_at IS NOT NULL
                  AND w.last_seen_at > now() - make_interval(mins => ${HOME_WORKER_AWAKE_MINUTES}))
              )
          )
        ORDER BY (j.priority >= ${URGENT_PRIORITY}) DESC, (j.preferred_worker_id = ${workerId}) DESC NULLS LAST,
                 j.priority DESC, j.created_at
        FOR UPDATE SKIP LOCKED
        LIMIT 1
      )
      UPDATE jobs SET
        status = 'running',
        worker_id = ${workerId},
        attempts = jobs.attempts + 1,
        lease_expires_at = now() + make_interval(secs => ${LEASE_SECONDS}),
        started_at = COALESCE(jobs.started_at, now()),
        progress = 0,
        message = 'Claimed'
      FROM next WHERE jobs.id = next.id
      RETURNING jobs.id, jobs.type, jobs.capability, jobs.payload, jobs.attempts, jobs.lease_expires_at
    `;
  });
  const job = rows[0];
  if (!job) return null;
  const [w] = await sql`SELECT name FROM workers WHERE id = ${workerId}`;
  await addJobEvent(job.id, "info", `Claimed by ${w?.name ?? workerId} (attempt ${job.attempts})`);
  return {
    id: job.id,
    type: job.type,
    capability: job.capability,
    // Run workspace (worker 0.25.0): a worker that cannot unpack a workspace gets the payload without the restore keys.
    payload: payloadForWorker((job.payload ?? {}) as Record<string, unknown>, capabilities),
    attempt: job.attempts,
    leaseExpiresAt: new Date(job.lease_expires_at).toISOString(),
    heartbeatIntervalSeconds: HEARTBEAT_SECONDS,
  };
}

/** Returns null if the job isn't running on this worker any more (lease lost). */
export async function heartbeat(jobId: string, workerId: string, progress?: number, message?: string) {
  const sql = db();
  const p = progress === undefined ? null : Math.max(0, Math.min(1, progress));
  const rows = await sql`
    UPDATE jobs SET
      lease_expires_at = now() + make_interval(secs => ${LEASE_SECONDS}),
      progress = COALESCE(${p}::real, progress),
      message = COALESCE(${message?.slice(0, 500) ?? null}::text, message)
    WHERE id = ${jobId} AND worker_id = ${workerId} AND status = 'running'
    RETURNING lease_expires_at, cancel_requested
  `;
  if (!rows[0]) return null;
  if (message) await addJobEvent(jobId, "info", message);
  return { leaseExpiresAt: new Date(rows[0].lease_expires_at).toISOString(), cancel: rows[0].cancel_requested as boolean };
}

export async function completeJob(jobId: string, workerId: string, result: Record<string, unknown>, message?: string) {
  const rows = await db()`
    UPDATE jobs SET status = 'succeeded', result = ${JSON.stringify(result)}::text::jsonb, progress = 1,
      message = ${message?.slice(0, 500) ?? "Done"}, finished_at = now(), lease_expires_at = NULL, error = NULL
    WHERE id = ${jobId} AND worker_id = ${workerId} AND status = 'running'
    RETURNING id
  `;
  if (rows[0]) await addJobEvent(jobId, "info", message ?? "Completed");
  return rows.length > 0;
}

export async function failJob(jobId: string, workerId: string, error: string, retryable: boolean) {
  if (retryable) {
    const cloned = await cloneOnFail(jobId, workerId, error);
    if (cloned) return true;
  }
  const rows = await db()`
    UPDATE jobs SET
      status = CASE WHEN ${retryable}::boolean AND attempts < max_attempts AND NOT cancel_requested THEN 'queued'
                    WHEN cancel_requested THEN 'cancelled' ELSE 'failed' END,
      run_after = now() + make_interval(secs => 60 * attempts),
      error = ${error.slice(0, 4000)},
      worker_id = NULL,
      lease_expires_at = NULL,
      finished_at = CASE WHEN ${retryable}::boolean AND attempts < max_attempts AND NOT cancel_requested
                         THEN NULL ELSE now() END
    WHERE id = ${jobId} AND worker_id = ${workerId} AND status = 'running'
    RETURNING status
  `;
  if (rows[0]) {
    await addJobEvent(jobId, "error", `${error.slice(0, 1000)} -> ${rows[0].status}`);
  }
  return rows.length > 0;
}

export async function cancelJob(jobId: string) {
  const sql = db();
  // Queued jobs cancel immediately; running jobs are told on their next heartbeat.
  const [row] = await sql`
    UPDATE jobs SET
      cancel_requested = true,
      status = CASE WHEN status = 'queued' THEN 'cancelled' ELSE status END,
      finished_at = CASE WHEN status = 'queued' THEN now() ELSE finished_at END
    WHERE id = ${jobId} AND status IN ('queued', 'running')
    RETURNING status
  `;
  if (row) await addJobEvent(jobId, "warn", row.status === "cancelled" ? "Cancelled" : "Cancel requested");
}

export async function retryJob(jobId: string) {
  // A Muse task is retried as a new job; the old one keeps its failed or cancelled record and points at the new one.
  const cloned = await db().begin(async (tx): Promise<string | { refused: string } | null> => {
    const [j] = await tx`SELECT * FROM jobs WHERE id = ${jobId} AND status IN ('failed', 'cancelled') FOR UPDATE`;
    if (!j || !clonesOnRetry({ type: j.type, payload: j.payload })) return null;
    // Already retried: the retry exists, a second one would run the task twice.
    if (supersededBy(j.result)) return "";
    // A facade job of a cancelled task (or an attempt the task moved on from) is not retried at all: neither cloned
    // nor requeued, so a Retry click cannot bring back work the agent cancelled.
    const refused = await facadeCloneBlock(tx, j);
    if (refused) return { refused };
    return supersedeWithClone(tx, toCloneSource(j), { closeOld: false, runAfterSec: 0 });
  });
  if (cloned !== null && typeof cloned === "object") {
    await addJobEvent(jobId, "info", `Not retried: ${cloned.refused}`);
    return;
  }
  if (cloned === "") return;
  if (cloned) {
    await addJobEvent(jobId, "info", `Retried manually as ${cloned}`);
    await addJobEvent(cloned, "info", `Retry of ${jobId}`);
    return;
  }
  const [row] = await db()`
    UPDATE jobs SET status = 'queued', attempts = 0, error = NULL, cancel_requested = false,
      run_after = now(), finished_at = NULL, progress = 0, message = 'Requeued',
      -- A requeue respects the lock again: a release given for an earlier attempt does not carry over.
      takeover_at = NULL, takeover_by = NULL
    WHERE id = ${jobId} AND status IN ('failed', 'cancelled')
    RETURNING id
  `;
  if (row) await addJobEvent(jobId, "info", "Requeued manually");
}

/**
 * Releases a job's claim lock so another compatible worker may take it: the owner's takeover. Only a queued, locked job
 * that has not been released yet. Returns when it was released, or null when there was nothing to release.
 */
export async function releaseJobLock(jobId: string, by: string): Promise<Date | null> {
  const [row] = await db()`
    UPDATE jobs SET takeover_at = now(), takeover_by = ${by}
    WHERE id = ${jobId} AND status = 'queued' AND worker_locked AND takeover_at IS NULL
    RETURNING takeover_at
  `;
  if (!row) return null;
  await addJobEvent(jobId, "info", `Lock released by ${by}: any compatible worker may claim this job now`);
  return new Date(row.takeover_at as string | Date);
}
