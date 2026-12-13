import "server-only";
import { db } from "./db.ts";
import { audit } from "./audit.ts";
import {
  agentKeyDisplayPrefix,
  AGENT_KEY_NAME_MAX,
  type AgentTier,
  generateAgentKeySecret,
  hashAgentKey,
  UNAUTHENTICATED_MESSAGE,
  bearerFromHeader,
  parseRunCode,
} from "@/lib/studio/agent-keys.ts";

/**
 * Thin database wrapper for agent API keys. The rules (hashing, tiers, codes) live in lib/studio/agent-keys.ts.
 *
 * Run codes ("VS-0042") are assigned by the database: pipeline_runs.code defaults to next_run_code(), so every run gets
 * one however it starts. FEAT-003's produce tool needs no code helper. It passes `agentKeyId` and `idempotencyKey` to
 * startRun (see director.ts), then reads the code back with runCodeFor(runId), and looks a run up by what a person said
 * with findRunByCode(). Before calling startRun it should call findRunByIdempotency() and return that run if one exists.
 */

export interface AgentKeyRow {
  id: string;
  name: string;
  tier: AgentTier;
  prefix: string;
  createdAt: Date;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
  /** May call skills_publish (migration 0031). Staff keys may publish whatever this says. */
  canPublishSkills: boolean;
}

export type AgentAuth =
  | { ok: true; keyId: string; name: string; tier: AgentTier; canPublishSkills: boolean }
  | { ok: false; reason: string };

function toRow(r: Record<string, unknown>): AgentKeyRow {
  return {
    id: r.id as string,
    name: r.name as string,
    tier: r.tier as AgentTier,
    prefix: r.prefix as string,
    createdAt: r.created_at as Date,
    lastUsedAt: (r.last_used_at as Date | null) ?? null,
    revokedAt: (r.revoked_at as Date | null) ?? null,
    canPublishSkills: r.can_publish_skills === true,
  };
}

/** Makes a key. The secret is returned here and never again: only its hash is stored. */
export async function createAgentKey(input: { name: string; tier: AgentTier; createdBy: string | null }): Promise<{ id: string; secret: string; prefix: string }> {
  const name = input.name.trim().slice(0, AGENT_KEY_NAME_MAX);
  const secret = generateAgentKeySecret();
  const prefix = agentKeyDisplayPrefix(secret);
  const [row] = await db()`
    INSERT INTO agent_keys (name, tier, key_hash, prefix, created_by)
    VALUES (${name}, ${input.tier}, ${hashAgentKey(secret)}, ${prefix}, ${input.createdBy})
    RETURNING id
  `;
  await audit({ userId: input.createdBy, action: "agent_key.created", target: row!.id as string, detail: { name, tier: input.tier, prefix } });
  return { id: row!.id as string, secret, prefix };
}

export async function listAgentKeys(): Promise<AgentKeyRow[]> {
  const rows = await db()`
    SELECT id, name, tier, prefix, created_at, last_used_at, revoked_at, can_publish_skills FROM agent_keys
    ORDER BY revoked_at IS NOT NULL, created_at DESC
  `;
  return rows.map(toRow);
}

/** Revoking is permanent and keeps the row, so runs made with the key still show who made them. */
export async function revokeAgentKey(id: string, userId: string | null): Promise<boolean> {
  const rows = await db()`UPDATE agent_keys SET revoked_at = now() WHERE id = ${id} AND revoked_at IS NULL RETURNING id`;
  if (rows.length > 0) await audit({ userId, action: "agent_key.revoked", target: id });
  return rows.length > 0;
}

/**
 * The owner allows or stops skills_publish for one live key. Not a tier change: the key keeps its tier, and the flag is
 * one extra right (docs/agent-mcp.md). Returns false for an unknown or revoked key.
 */
export async function setAgentKeyPublishSkills(id: string, allowed: boolean, userId: string | null): Promise<boolean> {
  const rows = await db()`UPDATE agent_keys SET can_publish_skills = ${allowed} WHERE id = ${id} AND revoked_at IS NULL RETURNING id`;
  if (rows.length > 0) await audit({ userId, action: "agent_key.publish_skills", target: id, detail: { allowed } });
  return rows.length > 0;
}

/**
 * Checks a request's Authorization header. Fails closed, and every failure gives the same reason (no header, malformed,
 * unknown, revoked, or no keys at all), so a caller learns nothing about which keys exist.
 * The lookup is by hash, an indexed equality on a value the caller cannot choose a useful prefix of.
 */
export async function authenticateAgent(authorization: string | null | undefined): Promise<AgentAuth> {
  const sql = db();
  const secret = bearerFromHeader(authorization);
  if (secret) {
    const [row] = await sql`
      UPDATE agent_keys SET last_used_at = now()
      WHERE key_hash = ${hashAgentKey(secret)} AND revoked_at IS NULL
      RETURNING id, name, tier, can_publish_skills
    `;
    if (row) return { ok: true, keyId: row.id as string, name: row.name as string, tier: row.tier as AgentTier, canPublishSkills: row.can_publish_skills === true };
  }
  return { ok: false, reason: UNAUTHENTICATED_MESSAGE };
}

/** The short code of a run, e.g. "VS-0042". */
export async function runCodeFor(runId: string): Promise<string | null> {
  const [row] = await db()`SELECT code FROM pipeline_runs WHERE id = ${runId}`;
  return (row?.code as string | undefined) ?? null;
}

/** A run by what a person typed ("vs-42"). Null when it is not a code or no run has it. */
export async function findRunByCode(input: string): Promise<{ id: string; code: string } | null> {
  const code = parseRunCode(input);
  if (!code) return null;
  const [row] = await db()`SELECT id, code FROM pipeline_runs WHERE code = ${code}`;
  return row ? { id: row.id as string, code: row.code as string } : null;
}

/** The run this key already made for this idempotency key, so a retried call returns it instead of starting another. */
export async function findRunByIdempotency(agentKeyId: string, idempotencyKey: string): Promise<{ id: string; code: string } | null> {
  const [row] = await db()`
    SELECT id, code FROM pipeline_runs WHERE agent_key_id = ${agentKeyId} AND idempotency_key = ${idempotencyKey}
  `;
  return row ? { id: row.id as string, code: row.code as string } : null;
}
