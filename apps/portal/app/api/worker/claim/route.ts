import { after } from "next/server";
import { z } from "zod";
import type { ClaimResponse } from "@venstudio/protocol";
import { db } from "@/lib/server/db.ts";
import { claimJob } from "@/lib/server/jobs.ts";
import { sanitizeCapabilities } from "@/lib/server/workers.ts";
import { parseJson, withWorker } from "@/lib/server/worker-api.ts";
import { nudgeRecovery } from "@/lib/server/director.ts";
import { issueBridgeToken } from "@/lib/server/muse-bridge.ts";
import { connectorRecentlyUsed } from "@/lib/server/muse-connector.ts";
import { shouldIssueBridge } from "@/lib/studio/muse-bridge.ts";

export const dynamic = "force-dynamic";
// Long-poll requests stay open up to MAX_WAIT_SECONDS.
export const maxDuration = 60;

const MAX_WAIT_SECONDS = 25;
const POLL_MS = 1500;

const webglStatusShape = z.object({
  needed: z.boolean(),
  ready: z.boolean(),
  reason: z.string().max(300).nullable(),
  packs: z.array(z.string().max(80)).max(20),
  // Worker 0.40.0+: the style-index WebGL2 packs this machine does not have, so "withheld" and "never arrived" can
  // be told apart. Stripped from a worker that does not send it.
  missing: z.array(z.string().max(80)).max(20).optional(),
});

const schema = z.object({
  capabilities: z.array(z.string().max(80)).max(100),
  mode: z.enum(["tick", "hold", "daemon"]),
  version: z.string().max(40),
  waitSeconds: z.number().int().min(0).max(300).optional(),
  jobTypes: z.array(z.string().max(40)).max(20).optional(),
  // Worker 0.12.0+: how each environment its packs need stands (installing, ready after its probe, failed with why).
  environments: z
    .array(
      z.object({
        id: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/),
        version: z.string().regex(/^\d{1,6}\.\d{1,6}\.\d{1,6}$/),
        // "unsupported" (worker 0.23.1+): skipped on this worker (it runs as root), not retried.
        status: z.enum(["installing", "ready", "failed", "unsupported"]),
        detail: z.string().max(500),
        packs: z.array(z.string().max(80)).max(20),
        at: z.string().max(40),
      }),
    )
    .max(50)
    .optional(),
  // Worker 0.32.0+: the Full Agent decision and why, so an owner sees which requirement is unmet.
  agentStatus: z
    .object({
      profile: z.enum(["muse-full", "standard"]).nullable(),
      override: z.string().max(16).nullable(),
      enabled: z.boolean(),
    })
    .optional(),
  // Worker 0.34.0+: this machine's WebGL2 verdict, so a withheld WebGL2 pack is explained instead of only counted.
  webglStatus: webglStatusShape.optional(),
  // Worker 0.40.0+: what starts this worker and whether its agent-wake fired. Without it, a worker that is online with
  // every capability and does nothing is indistinguishable from one that is being given no work.
  runtimeStatus: z
    .object({
      mode: z.enum(["hold", "tick", "daemon"]),
      scheduler: z.enum(["systemd", "cron", "none"]),
      agentWake: z.boolean(),
      // Worker 0.41.0+: which wake this machine actually has. A Muse VM wakes by its agent's own hook and has no shell
      // command to pin, so `agentWake: false` there means "no command", not "nothing wakes it".
      wakeMechanism: z.enum(["muse-hook", "command", "none"]).optional(),
      hookId: z.string().max(80).nullable().optional(),
      hookEnabled: z.boolean().optional(),
      lastHookPoll: z.string().max(40).nullable().optional(),
      staleInboxTasks: z.number().int().min(0).max(100_000).optional(),
      wakeLastAt: z.string().max(40).nullable(),
      wakeLastError: z.string().max(300).nullable(),
      waiting: z.number().int().min(0).max(10_000),
    })
    .optional(),
  // Worker 0.43.0+: what it proved about itself. Stored as sent; the page derives ready/degraded from the evidence
  // rather than trusting the label (lib/studio/worker-readiness.ts), so a machine that claims ready without a browser is
  // shown as the disagreement it is.
  readiness: z
    .object({
      state: z.enum(["ready", "degraded"]),
      at: z.string().max(40),
      version: z.string().max(40),
      render: z.object({
        browser: z.string().max(80).nullable(),
        browserPath: z.string().max(400).nullable(),
        webgl: webglStatusShape.nullable(),
        withheld: z.array(z.object({ capability: z.string().max(80), reason: z.string().max(300) })).max(20),
        proved: z.array(z.string().max(80)).max(20),
      }),
      wake: z.object({
        mechanism: z.enum(["muse-hook", "command", "none"]),
        provedAt: z.string().max(40).nullable(),
        detail: z.string().max(300).nullable(),
      }),
      refusal: z.object({ item: z.string().max(300), ok: z.boolean().nullable(), detail: z.string().max(300).nullable() }),
      reasons: z.array(z.string().max(300)).max(20),
    })
    .optional(),
});

/** Workers released before job types were sent can only run these. */
const LEGACY_JOB_TYPES = ["echo", "smoke-test"];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function POST(req: Request) {
  return withWorker(req, async (worker) => {
    const input = await parseJson(req, schema);
    if (input instanceof Response) return input;
    const capabilities = sanitizeCapabilities(input.capabilities);
    const jobTypes = input.jobTypes ?? LEGACY_JOB_TYPES;
    // A worker before 0.12.0 sends no environments: stored as an empty list, so nothing stale is shown for it.
    const environments = JSON.stringify((input.environments ?? []).map((e) => ({ ...e, detail: e.detail.slice(0, 300) })));
    // A worker before 0.32.0 sends no agentStatus: stored as NULL, so the page says "not reported yet".
    const agentStatus = input.agentStatus ? JSON.stringify(input.agentStatus) : null;
    // A worker before 0.34.0 sends no webglStatus: stored as NULL, so nothing is explained rather than guessed at.
    const webglStatus = input.webglStatus ? JSON.stringify(input.webglStatus) : null;
    // A worker before 0.40.0 sends no runtimeStatus: NULL, so the page says "not reported" instead of "no scheduler".
    const runtimeStatus = input.runtimeStatus ? JSON.stringify(input.runtimeStatus) : null;
    // A worker before 0.43.0 sends no readiness: NULL, which reads as `provisioning` — installed, nothing proved yet.
    const readiness = input.readiness ? JSON.stringify(input.readiness) : null;
    const sql = db();
    await sql`
      UPDATE workers SET capabilities = ${capabilities}::text[], mode = ${input.mode}, version = ${input.version},
        job_types = ${jobTypes}::text[], environments = ${environments}::text::jsonb,
        agent_status = ${agentStatus}::text::jsonb, webgl_status = ${webglStatus}::text::jsonb,
        runtime_status = ${runtimeStatus}::text::jsonb,
        readiness = ${readiness}::text::jsonb,
        last_claim_at = now()
      WHERE id = ${worker.id}
    `;
    // Workers in hold mode call here every ~25 s, so this is the studio's heartbeat when no page is open: it resumes
    // stages whose wait for Hermes is over and repairs stuck work. Throttled to one pass a minute, after the response.
    after(() => nudgeRecovery());
    // Draining workers finish what they have but get nothing new.
    if (worker.status !== "active") return new Response(null, { status: 204 });

    const waitMs = Math.min(input.waitSeconds ?? 0, MAX_WAIT_SECONDS) * 1000;
    const until = Date.now() + waitMs;
    let touched = Date.now();
    for (;;) {
      const job = await claimJob(worker.id, capabilities, jobTypes);
      if (job) {
        // An agent-task handed to a worker that has the studio bridge (0.22.0+) gets a token for this one task.
        if (shouldIssueBridge(job, input.version)) {
          const token = await issueBridgeToken(job.id, job.payload).catch((err: unknown) => {
            console.error("could not issue a bridge token", err instanceof Error ? err.message : String(err));
            return null;
          });
          if (token) job.bridgeToken = token;
        }
        // A worker whose Muse connector key was used in the last 14 days is told so in TASK.md (worker 0.45.0+). Only the
        // copy handed to the worker carries the flag; nothing is stored, and an older worker ignores the unknown field.
        if (job.type === "agent-task" && (await connectorRecentlyUsed(worker.id).catch(() => false))) job.payload = { ...job.payload, connector: true };
        return Response.json({ job } satisfies ClaimResponse, { headers: { "cache-control": "no-store" } });
      }
      if (Date.now() + POLL_MS > until || req.signal.aborted) break;
      await sleep(POLL_MS);
      // Stop waiting if the worker was drained or revoked meanwhile.
      const [w] = await sql`SELECT status FROM workers WHERE id = ${worker.id}`;
      if (!w || w.status !== "active") break;
      if (Date.now() - touched > 15_000) {
        touched = Date.now();
        await sql`UPDATE workers SET last_seen_at = now(), last_claim_at = now() WHERE id = ${worker.id}`;
      }
    }
    return new Response(null, { status: 204 });
  });
}
