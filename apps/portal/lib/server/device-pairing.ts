import "server-only";
import type { Capability } from "@venstudio/protocol";
import { db } from "./db.ts";
import { randomToken, sha256Hex } from "../crypto/tokens.ts";
import { createWorkerWithToken } from "./workers.ts";
import {
  DEVICE_PAIRING_MINUTES,
  DEVICE_POLL_SECONDS,
  devicePairingState,
  normalizeUserCode,
  userCode,
  verifyUrl,
  type DevicePairingRow,
  type DevicePairingState,
} from "../studio/device-pairing.ts";

export { DEVICE_PAIRING_MINUTES, DEVICE_POLL_SECONDS, devicePairingState, normalizeUserCode, userCode, verifyUrl };
export type { DevicePairingRow, DevicePairingState };

/**
 * Device approval: how a worker pairs when no person can type a secret into it (0.42.0).
 *
 * The enrollment code assumed an owner at a keyboard on the machine being paired. On a Muse VM the agent has the
 * terminal and the owner has a chat window, so a code — the 60-bit secret — had to travel through the transcript to get
 * there. This flow splits that in two:
 *
 *  - the **device code** is 32 random bytes, created here, returned once to the machine, kept in `app/pair.json` (0600)
 *    and stored only as a hash. It never leaves that machine and never appears in a prompt, a chat or an argument list.
 *  - the **user code** is 8 characters from the same alphabet as enrollment codes. It is deliberately *not* a secret:
 *    RFC 8628 says so, and it is safe in a chat because it does nothing on its own. A signed-in owner approves it in the
 *    portal, and only then does the machine's device code buy a worker token.
 *
 * The link (`/pair?c=…`) is a convenience over the same thing, not a different mechanism: following it opens the
 * approval page. Telegram and WhatsApp fetch links for previews, so a link that paired on GET would be consumed by a
 * preview bot; a page that shows an approve button is not.
 */

export interface DevicePairingStart {
  /** The secret. Only the machine that asked for it ever sees it again; the portal keeps its hash. */
  deviceCode: string;
  /** Not a secret: the owner enters this (or follows the link) to approve. */
  userCode: string;
  verifyUrl: string;
  expiresAt: string;
  intervalSec: number;
}

/**
 * The start endpoint is unauthenticated — the machine has no token yet — so it is also the one an attacker can flood.
 * Five open requests per address and 200 overall is far above a fleet bootstrap and far below useful abuse; a request
 * that is turned away here changes nothing for the machines already waiting.
 */
export async function devicePairingQuotaOk(ip: string | null): Promise<boolean> {
  const [row] = await db()<{ mine: number; open: number }[]>`
    SELECT
      count(*) FILTER (WHERE ip IS NOT DISTINCT FROM ${ip})::int AS mine,
      count(*)::int AS open
    FROM device_pairings
    WHERE claimed_at IS NULL AND denied_at IS NULL AND expires_at > now() AND created_at > now() - interval '1 hour'
  `;
  return row.mine < 5 && row.open < 200;
}

/** Creates a pairing request. Unauthenticated on purpose: the machine being paired has no token yet. */
export async function startDevicePairing(input: {
  name: string;
  host: "muse" | "vps" | "local";
  version: string;
  ip: string | null;
  portalUrl: string;
}): Promise<DevicePairingStart> {
  const deviceCode = randomToken(32);
  const code = userCode();
  const expiresAt = new Date(Date.now() + DEVICE_PAIRING_MINUTES * 60_000);
  await db()`
    INSERT INTO device_pairings (device_code_hash, user_code, name, host, version, ip, expires_at)
    VALUES (${sha256Hex(deviceCode)}, ${code}, ${input.name.slice(0, 80)}, ${input.host}, ${input.version.slice(0, 40)},
            ${input.ip}, ${expiresAt})
  `;
  return {
    deviceCode,
    userCode: code,
    verifyUrl: verifyUrl(input.portalUrl, code),
    expiresAt: expiresAt.toISOString(),
    intervalSec: DEVICE_POLL_SECONDS,
  };
}

/** The row behind a device code, for the machine that holds it. Returning it does not consume anything. */
export async function devicePairingByDeviceCode(deviceCode: string): Promise<DevicePairingRow | null> {
  const [row] = await db()<DevicePairingRow[]>`
    SELECT id, name, host, version, ip, created_at, expires_at, approved_at, denied_at, claimed_at, worker_id
    FROM device_pairings WHERE device_code_hash = ${sha256Hex(deviceCode)}
  `;
  return row ?? null;
}

/** The row behind a user code, for the owner who is about to approve it. */
export async function devicePairingByUserCode(input: string): Promise<DevicePairingRow | null> {
  const code = normalizeUserCode(input);
  if (!/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(code)) return null;
  const [row] = await db()<DevicePairingRow[]>`
    SELECT id, name, host, version, ip, created_at, expires_at, approved_at, denied_at, claimed_at, worker_id
    FROM device_pairings WHERE user_code = ${code}
  `;
  return row ?? null;
}

/**
 * The owner's decision. Only a pending, unclaimed, unexpired pairing can be approved, and the update is the claim: two
 * browsers approving at once cannot both win.
 */
export async function approveDevicePairing(input: {
  userCode: string;
  userId: string;
  ip: string | null;
}): Promise<
  { ok: true; row: DevicePairingRow } | { ok: false; reason: "unknown" | "expired" | "denied" | "claimed" | "approved" }
> {
  const code = normalizeUserCode(input.userCode);
  const sql = db();
  return sql.begin(async (tx) => {
    const [row] = await tx<DevicePairingRow[]>`
      SELECT id, name, host, version, ip, created_at, expires_at, approved_at, denied_at, claimed_at, worker_id
      FROM device_pairings WHERE user_code = ${code} FOR UPDATE
    `;
    if (!row) return { ok: false as const, reason: "unknown" as const };
    const state = devicePairingState(row);
    if (state !== "pending") {
      return { ok: false as const, reason: state === "expired" ? ("expired" as const) : state };
    }
    const [updated] = await tx<DevicePairingRow[]>`
      UPDATE device_pairings SET approved_at = now(), approved_by = ${input.userId}
      WHERE id = ${row.id}
      RETURNING id, name, host, version, ip, created_at, expires_at, approved_at, denied_at, claimed_at, worker_id
    `;
    await tx`INSERT INTO audit_log (action, target, ip) VALUES ('worker.pair.approved', ${updated.name}, ${input.ip})`;
    return { ok: true as const, row: updated };
  });
}

export async function denyDevicePairing(input: { userCode: string; userId: string; ip: string | null }): Promise<boolean> {
  const code = normalizeUserCode(input.userCode);
  const [row] = await db()<{ name: string }[]>`
    UPDATE device_pairings SET denied_at = now()
    WHERE user_code = ${code} AND denied_at IS NULL AND claimed_at IS NULL
    RETURNING name
  `;
  if (!row) return false;
  await db()`INSERT INTO audit_log (action, target, ip) VALUES ('worker.pair.denied', ${row.name}, ${input.ip})`;
  return true;
}

/**
 * The machine collecting its token. The pairing must be approved and unclaimed; claiming it creates the worker and
 * returns the token exactly once. Everything here is one transaction, so a device code cannot buy two workers.
 */
export async function claimDeviceToken(input: {
  deviceCode: string;
  ip: string | null;
  capabilities: Capability[];
}): Promise<
  | { status: "pending" | "denied" | "expired" | "claimed" }
  | { status: "paired"; workerId: string; token: string; name: string }
> {
  const hash = sha256Hex(input.deviceCode);
  const sql = db();
  return sql.begin(async (tx) => {
    const [row] = await tx<DevicePairingRow[]>`
      SELECT id, name, host, version, ip, created_at, expires_at, approved_at, denied_at, claimed_at, worker_id
      FROM device_pairings WHERE device_code_hash = ${hash} FOR UPDATE
    `;
    if (!row) return { status: "expired" as const };
    const state = devicePairingState(row);
    if (state !== "approved") return { status: state };
    const created = await createWorkerWithToken(tx, {
      name: row.name,
      host: row.host,
      capabilities: input.capabilities,
      version: row.version,
      ip: input.ip,
    });
    await tx`UPDATE device_pairings SET claimed_at = now(), worker_id = ${created.workerId} WHERE id = ${row.id}`;
    return { status: "paired" as const, workerId: created.workerId, token: created.token, name: row.name };
  });
}

/** A pairing waiting for a decision, with the code the owner needs to open it. */
export type OpenDevicePairingRow = DevicePairingRow & { user_code: string };

/** Pairings waiting for a decision, newest first: the Workers page shows them so approval is one click away. */
export async function openDevicePairings(): Promise<OpenDevicePairingRow[]> {
  return db()<OpenDevicePairingRow[]>`
    SELECT id, user_code, name, host, version, ip, created_at, expires_at, approved_at, denied_at, claimed_at, worker_id
    FROM device_pairings
    WHERE claimed_at IS NULL AND denied_at IS NULL AND expires_at > now()
    ORDER BY created_at DESC LIMIT 20
  `;
}