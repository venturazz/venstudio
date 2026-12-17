/**
 * Device approval, the pure half (0.42.0). Everything here is testable without a database or a request, which is where
 * the rules live: what a code looks like, where a pairing stands, and what the owner's link is.
 *
 * The flow itself is in `lib/server/device-pairing.ts`; the reasoning behind it is at the top of that file: the machine
 * keeps a device code (high entropy, never printed), the owner approves a user code (short, not a secret), and only the
 * approval turns the first into a worker token. That is what makes it the right pairing for a Muse VM, where the owner
 * has a chat window and the agent has the terminal.
 */
import { randomToken } from "../crypto/tokens.ts";

export const DEVICE_PAIRING_MINUTES = 15;
/** How often the machine should ask, in seconds. Slower on request (`slow_down`), as RFC 8628 asks. */
export const DEVICE_POLL_SECONDS = 5;

const USER_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O/1/I

/** A short, typable code: `WDJB-MJHT`. Eight characters of a 32-symbol alphabet is ~40 bits, spent once in 15 minutes. */
export function userCode(): string {
  const bytes = Buffer.from(randomToken(8), "base64url");
  let out = "";
  for (let i = 0; i < 8; i++) out += USER_CODE_ALPHABET[(bytes[i] ?? 0) & 31];
  return `${out.slice(0, 4)}-${out.slice(4)}`;
}

/** Accepts `wdjb-mjht`, `WDJBMJHT`, `wdjb mjht` — an owner typing a code off a screen types all three. */
export function normalizeUserCode(input: string): string {
  const raw = input.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  return raw.length === 8 ? `${raw.slice(0, 4)}-${raw.slice(4)}` : raw;
}

/** The link the owner taps. The code is in it as a convenience, not as authority. */
export function verifyUrl(portalUrl: string, code: string): string {
  return `${portalUrl.replace(/\/+$/, "")}/pair?c=${encodeURIComponent(code)}`;
}

export interface DevicePairingRow {
  id: string;
  name: string;
  host: "muse" | "vps" | "local";
  version: string;
  ip: string | null;
  created_at: Date;
  expires_at: Date;
  approved_at: Date | null;
  denied_at: Date | null;
  claimed_at: Date | null;
  worker_id: string | null;
}

export type DevicePairingState = "pending" | "approved" | "denied" | "expired" | "claimed";

/**
 * Where a pairing stands, from one row and the clock. Pure, so the states are testable without a database: the order
 * matters — a claimed pairing is finished whatever its dates say, and a denied one is denied even after it expires.
 */
export function devicePairingState(row: DevicePairingRow, now: Date = new Date()): DevicePairingState {
  if (row.claimed_at) return "claimed";
  if (row.denied_at) return "denied";
  if (row.approved_at) return "approved";
  if (row.expires_at.getTime() <= now.getTime()) return "expired";
  return "pending";
}

/** What the owner reads on the approval page, and the one sentence that says why approval is the boundary. */
export function pairingSummary(row: DevicePairingRow): string {
  const where = row.ip ? `from ${row.ip}` : "from an unknown address";
  return `a ${row.host} worker asking ${where}`;
}