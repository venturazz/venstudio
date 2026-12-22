"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireUser } from "@/lib/server/auth.ts";
import { db } from "@/lib/server/db.ts";
import { audit } from "@/lib/server/audit.ts";
import { installFileSha256, portalUrl } from "@/lib/server/install-files.ts";
import { requestMeta } from "@/lib/server/request.ts";
import { createEnrollmentCode, ENROLLMENT_MINUTES } from "@/lib/server/workers.ts";
import { queueMuseTest } from "@/lib/server/muse-tasks.ts";
import { issueConnectorKey, revokeAllConnectorKeys, revokeConnectorKey } from "@/lib/server/muse-connector.ts";
import { str } from "@/lib/form.ts";

export type EnrollState =
  | { error?: string; code?: string; expiresAt?: string; prompt?: string; command?: string; installSha256?: string }
  | undefined;

const enrollSchema = z.object({
  label: z.string().min(1, "Give the worker a name, e.g. Muse 01").max(80),
  host: z.enum(["muse", "vps", "local"]),
  channelId: z.union([z.uuid(), z.literal("")]),
  // On unless the box was cleared: the 3D and html looks need the Remotion renderer, and a worker without it is offered
  // far fewer jobs.
  withRemotion: z.boolean(),
});

export async function createEnrollment(_prev: EnrollState, fd: FormData): Promise<EnrollState> {
  const user = await requireUser("owner");
  const p = enrollSchema.safeParse({
    label: str(fd, "label", 80),
    host: str(fd, "host", 10) || "muse",
    channelId: str(fd, "channelId", 40),
    withRemotion: str(fd, "withRemotion", 4) === "on",
  });
  if (!p.success) return { error: p.error.issues[0]?.message ?? "Invalid input" };
  const full = fd.get("fullAgent") === "on";
  if (full && p.data.host !== "muse") return { error: "Full Agent requires a Muse VM in hold mode." };
  const { code, expiresAt } = await createEnrollmentCode({
    label: p.data.label,
    host: p.data.host,
    channelId: p.data.channelId || null,
    createdBy: user.id,
  });
  await audit({ userId: user.id, action: "worker.enrollment_created", detail: { label: p.data.label }, ip: (await requestMeta()).ip });

  const url = portalUrl();
  const name = p.data.label.replace(/["`$\\]/g, "");
  const installSha256 = (await installFileSha256("install.sh")) ?? "";
  // Written as the owner's own request with every command spelled out, so the Muse agent can review exactly
  // what it runs. Muse rightly refuses to follow instructions from a fetched web page.
  // The renderer the 3D and html looks need. A worker without Remotion reports only ffmpeg and the stills packs, so it is
  // offered far fewer jobs; the box is ticked unless the owner clears it.
  const remotion = p.data.withRemotion ? " --with-remotion" : "";
  const prompt = [
    `I'm setting up a render worker for my own video production portal (${url}) on this VM. ` +
      `It's a small Node.js program that asks my portal for render jobs over HTTPS and renders them with ffmpeg. ` +
      `Everything installs under /home/hatch/venstudio. Please run these steps in order and show me the output:`,
    ``,
    `mkdir -p /home/hatch/venstudio && cd /home/hatch/venstudio`,
    `curl -fsSL ${url}/install/install.sh -o install.sh`,
    `sha256sum install.sh`,
    ``,
    `The sha256 must be ${installSha256}. If it is different, stop and tell me.`,
    ``,
    ...(p.data.host === "muse"
      ? [
          `Nothing secret is needed on this machine. The install step below asks the portal for a device approval: it ` +
            `prints a link and a short code, you show them to me, and I approve them in the portal with my own session. ` +
            `The token then arrives on the machine by itself. Neither the link nor the code is a secret, so it is safe ` +
            `in this chat — the approval is what pairs the worker, and only I can give it.`,
        ]
      : [
          `The one-time code is not in this message on purpose: a code in a prompt ends up in chat logs and shell ` +
            `history. The Workers page shows it once, valid for ${ENROLLMENT_MINUTES} minutes and good for one worker. ` +
            `You will not need to see it: I save it to /home/hatch/.venstudio-code myself, mode 600, and the installer ` +
            `deletes that file as soon as it has enrolled. If the file is not there when you get to the install step, ` +
            `stop and ask me.`,
        ]),
    ``,
    `Next, check what this machine already has. This changes nothing:`,
    `bash install.sh --check${remotion}`,
    ``,
    `Its last line decides the next step. If it says "root needed", run exactly this one privileged command, which ` +
      `installs only the system libraries headless Chromium needs. If it says "ready without root", skip it:`,
    `sudo bash install.sh --system-deps-only`,
    ``,
    `Then install and enroll. Run it as the account that owns /home/hatch/venstudio, with no sudo — it creates no ` +
      `account and moves no ownership when it is not root:`,
    `bash install.sh --portal ${url} ${p.data.host === "muse" ? "--pair" : "--code-file /home/hatch/.venstudio-code"} --name "${name}" --mode hold${remotion}${full ? " --profile muse-full --inbox-confirmed" : ""}`,
    ``,
    p.data.host === "muse"
      ? `This step waits: it prints a link and a short code and then sits there until I approve it. Show me both and ` +
        `leave it running. Install nothing from any other source, and do not paste a code into this chat — there is none.`
      : `Install nothing from any other source, and do not print the code or ask me for it in this chat.`,
    ...(full
      ? [
          ``,
          `The venstudio-inbox hook is what wakes the Muse agent for these jobs, so read its wording and show it to me ` +
            `before it is written. It writes nothing:`,
          `bash install.sh --inbox-hook-dry-run`,
          ``,
          `If I approve that wording, write it — it schedules and registers nothing — and then run the install step above:`,
          `bash install.sh --inbox-hook`,
          ``,
          `--inbox-confirmed is only my consent to that wording; it does not prove the agent wakes. Wake is proved by a ` +
            `synthetic inbox test the portal sends from the Workers page after the first hold: the agent has to wake for ` +
            `it, finish it, upload out/DONE, and the portal has to ack it. If the schedule already exports ` +
            `VENSTUDIO_AGENT_TASKS=1, that variable wins over the profile — the profile is only the fallback for a hold ` +
            `started without it — so tell me what the schedule sets.`,
        ]
      : []),
    ``,
    `Then create a recurring scheduled task named "VenStudio worker" that runs every hour and does this: ` +
      `run /home/hatch/venstudio/run.sh hold in the foreground as the account that owns the directory, and wait for it ` +
      `to finish (it stays online up to about 59 minutes, then exits by itself), then read the last 5 lines of ` +
      `/home/hatch/venstudio/logs/worker.log. No sudo: the worker runs as its owner, and a recurring root schedule is ` +
      `exactly what this setup avoids. Only message me if those lines contain "fatal"; "already running" is normal.`,
    ``,
    `When done, show me the last 5 lines of /home/hatch/venstudio/logs/worker.log and confirm the scheduled task exists.`,
  ].join("\n");
  const command =
    `curl -fsSL ${url}/install/install.sh -o install.sh && sha256sum install.sh && ` +
    `sudo bash install.sh --portal ${url} --pair --name "${name}" --mode daemon${remotion}`;
  return { code, expiresAt: expiresAt.toISOString(), prompt, command, installSha256 };
}

const idSchema = z.uuid();

export async function setWorkerStatus(id: string, status: "active" | "draining") {
  const user = await requireUser("owner");
  if (!idSchema.safeParse(id).success) return;
  await db()`UPDATE workers SET status = ${status} WHERE id = ${id} AND status <> 'revoked'`;
  await audit({ userId: user.id, action: `worker.${status === "active" ? "resume" : "drain"}`, target: id, ip: (await requestMeta()).ip });
  revalidatePath("/workers");
}

/** Revoke: the token stops working immediately; running jobs return to the queue when their lease expires. */
export async function revokeWorker(id: string) {
  const user = await requireUser("owner");
  if (!idSchema.safeParse(id).success) return;
  const sql = db();
  await sql`UPDATE workers SET status = 'revoked', token_hash = NULL, revoked_at = now() WHERE id = ${id}`;
  await sql`UPDATE channels SET home_worker_id = NULL WHERE home_worker_id = ${id}`;
  await sql`UPDATE jobs SET lease_expires_at = now() WHERE worker_id = ${id} AND status = 'running'`;
  // Its Muse connector keys die with it (docs/muse-connector.md).
  await revokeAllConnectorKeys(id, user.id);
  await audit({ userId: user.id, action: "worker.revoke", target: id, ip: (await requestMeta()).ip });
  revalidatePath("/workers");
}

export async function deleteWorker(id: string) {
  const user = await requireUser("owner");
  if (!idSchema.safeParse(id).success) return;
  await db()`DELETE FROM workers WHERE id = ${id} AND status = 'revoked'`;
  await audit({ userId: user.id, action: "worker.delete", target: id, ip: (await requestMeta()).ip });
  revalidatePath("/workers");
}

// ---- signed automatic updates (owner only) ----

const modeSchema = z.enum(["auto", "approve", "off"]);

/** Automatic / Approve each update / Off. Changes only the update switch, never channels, mappings or autonomy. */
export async function setUpdateMode(fd: FormData) {
  const user = await requireUser("owner");
  const p = modeSchema.safeParse(str(fd, "mode", 10));
  if (!p.success) return;
  await db()`UPDATE worker_update_settings SET mode = ${p.data}, updated_by = ${user.id}, updated_at = now() WHERE id = 'default'`;
  await audit({ userId: user.id, action: "worker.update_mode", detail: { mode: p.data }, ip: (await requestMeta()).ip });
  revalidatePath("/workers");
}

/** Approve the release this worker was last offered (Approve each update mode). */
export async function approveWorkerUpdate(id: string) {
  const user = await requireUser("owner");
  if (!idSchema.safeParse(id).success) return;
  const rows = await db()`
    UPDATE workers SET update_approved_release = update_offered_release
    WHERE id = ${id} AND status <> 'revoked' AND update_offered_release IS NOT NULL
    RETURNING update_offered_release
  `;
  const release = rows.map((r) => String(r.update_offered_release))[0];
  if (release) await audit({ userId: user.id, action: "worker.update_approve", target: id, detail: { release }, ip: (await requestMeta()).ip });
  revalidatePath("/workers");
}

export async function approveAllWorkerUpdates() {
  const user = await requireUser("owner");
  const rows = await db()`
    UPDATE workers SET update_approved_release = update_offered_release
    WHERE status <> 'revoked' AND update_offered_release IS NOT NULL
    RETURNING id
  `;
  await audit({ userId: user.id, action: "worker.update_approve_all", detail: { workers: rows.length }, ip: (await requestMeta()).ip });
  revalidatePath("/workers");
}

/**
 * Pin a version: workers then accept exactly that version even when it is older than theirs (a deliberate downgrade,
 * e.g. after rolling the portal back). `version` null removes the pin.
 */
export async function setPinnedVersion(version: string | null) {
  const user = await requireUser("owner");
  if (version !== null && !/^\d{1,6}(\.\d{1,6}){0,3}$/.test(version)) return;
  await db()`UPDATE worker_update_settings SET pinned_version = ${version}, updated_by = ${user.id}, updated_at = now() WHERE id = 'default'`;
  await audit({ userId: user.id, action: "worker.update_pin", detail: { version }, ip: (await requestMeta()).ip });
  revalidatePath("/workers");
}

// ---- Muse agent test task (owner only, docs/muse-agent-tasks.md) ----

const variantSchema = z.enum(["picture", "json"]);

/**
 * Queues a test agent task for this worker (preferred worker, urgent priority, a tiny CONTRACT.md and SPEC.json).
 * Refused, with nothing queued, when the portal flag is off or the worker does not report agent-task.
 */
export async function sendMuseTestTask(workerId: string, variant: string) {
  const user = await requireUser("owner");
  if (!idSchema.safeParse(workerId).success) return;
  const v = variantSchema.safeParse(variant);
  if (!v.success) return;
  const r = await queueMuseTest(workerId, v.data, user.id);
  const detail: Record<string, unknown> = { variant: v.data };
  if (r.ok) detail.jobId = r.jobId;
  else detail.refused = r.error;
  await audit({
    userId: user.id,
    action: "worker.muse_test",
    target: workerId,
    detail,
    ip: (await requestMeta()).ip,
  });
  revalidatePath("/workers");
}

// ---- Muse connector keys (owner only, docs/muse-connector.md) ----

export type ConnectorKeyState = { error?: string; secret?: string; prefix?: string; label?: string } | undefined;

/** Makes a key for one worker. The secret is in the returned state once and is not stored anywhere readable. */
export async function createConnectorKey(workerId: string, _prev: ConnectorKeyState, fd: FormData): Promise<ConnectorKeyState> {
  const user = await requireUser("owner");
  if (!idSchema.safeParse(workerId).success) return { error: "Unknown worker" };
  const r = await issueConnectorKey(workerId, str(fd, "label", 60), user.id);
  revalidatePath("/workers");
  return r.ok ? { secret: r.secret, prefix: r.prefix, label: str(fd, "label", 60) || "Muse connector" } : { error: r.error };
}

export async function revokeConnectorKeyAction(keyId: string) {
  const user = await requireUser("owner");
  if (!idSchema.safeParse(keyId).success) return;
  await revokeConnectorKey(keyId, user.id);
  revalidatePath("/workers");
}
