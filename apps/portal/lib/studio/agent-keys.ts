/**
 * Agent API keys: the pure part (no database, no request).
 *
 * An outside agent calls the studio with a bearer secret. This module makes the secret, hashes it for storage, checks
 * a presented secret against a stored hash, orders the five tiers, and formats and reads the short run codes
 * ("VS-0042") the agent and the owner use to talk about one video.
 *
 * Tiers are a strict ladder of five: `read` can look, `generate` can also start work that costs worker time (a video,
 * or a Muse task), `review` can also ask Muse to review a run, `repair` is reserved for muse_repair_job (not built yet,
 * so today it can do what review can), and `staff` can also decide things a person would (approve, publish) and sees
 * every run. A higher tier always includes the lower ones, so one comparison answers every permission question. The
 * three original tiers keep their meaning: review and repair sit between generate and staff.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export const AGENT_TIERS = ["read", "generate", "review", "repair", "staff"] as const;
export type AgentTier = (typeof AGENT_TIERS)[number];

const RANK: Record<AgentTier, number> = { read: 0, generate: 1, review: 2, repair: 3, staff: 4 };

/** Recognisable on sight and greppable in leaked logs or repos, so a stray secret can be found and revoked. */
export const AGENT_KEY_PREFIX = "vsk_";
/** Characters of the secret kept for display: the marker plus a few random ones. */
export const AGENT_KEY_DISPLAY_CHARS = 8;
export const AGENT_KEY_NAME_MAX = 80;

/**
 * The one answer to every caller that presents no usable key: no header, a malformed one, an unknown key, a revoked key,
 * or a studio with no keys at all. It must not differ between these, so an anonymous caller learns nothing about keys.
 */
export const UNAUTHENTICATED_MESSAGE = "Authentication required. Send a valid agent key as a Bearer token. The owner creates keys in Settings > Agent keys.";

/** The JSON body of a 401. Pure, and the same for every unauthenticated case. */
export function unauthenticatedBody(): { error: string } {
  return { error: UNAUTHENTICATED_MESSAGE };
}

export function isAgentTier(value: unknown): value is AgentTier {
  return typeof value === "string" && (AGENT_TIERS as readonly string[]).includes(value);
}

/** True when a key of `have` may do something that needs `needed`. An unknown tier is never enough. */
export function can(have: unknown, needed: AgentTier): boolean {
  return isAgentTier(have) && RANK[have] >= RANK[needed];
}

/** A new secret: the marker plus 32 random bytes as base64url (256 bits). */
export function generateAgentKeySecret(): string {
  return AGENT_KEY_PREFIX + randomBytes(32).toString("base64url");
}

/** SHA-256 hex. The secret is random, so a slow password hash would add cost and no safety. */
export function hashAgentKey(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}

/** The part of a secret that is safe to keep and show. */
export function agentKeyDisplayPrefix(secret: string): string {
  return secret.slice(0, AGENT_KEY_DISPLAY_CHARS);
}

/** Compares hashes, not secrets, in constant time. Two sha256 hex strings are always the same length. */
export function verifyAgentKey(secret: string, storedHash: string): boolean {
  const a = Buffer.from(hashAgentKey(secret));
  const b = Buffer.from(storedHash);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Pulls the secret out of an `Authorization` header. Only the Bearer scheme, only something shaped like our keys. */
export function bearerFromHeader(header: string | null | undefined): string | null {
  if (!header) return null;
  const m = /^Bearer\s+(\S+)\s*$/i.exec(header);
  if (!m) return null;
  const token = m[1]!;
  return token.startsWith(AGENT_KEY_PREFIX) && token.length <= 200 ? token : null;
}

/** "VS-0042" for 42. Past 9999 the number just grows, matching next_run_code() in the database. */
export function formatRunCode(n: number): string {
  if (!Number.isInteger(n) || n < 1) throw new Error("A run number is a positive whole number");
  return `VS-${n < 10000 ? String(n).padStart(4, "0") : String(n)}`;
}

/** Reads what a person typed ("vs-42", " VS-0042 ") into the canonical code, or null when it is not one. */
export function parseRunCode(input: string): string | null {
  const m = /^VS-?(\d{1,12})$/i.exec(input.trim());
  if (!m) return null;
  const n = Number(m[1]);
  return n >= 1 && Number.isSafeInteger(n) ? formatRunCode(n) : null;
}

/** An idempotency key is caller-chosen text; keep it short and plain so it is safe to store and index. */
export function cleanIdempotencyKey(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const v = input.trim();
  return v.length >= 1 && v.length <= 128 && /^[\x21-\x7e]+$/.test(v) ? v : null;
}
