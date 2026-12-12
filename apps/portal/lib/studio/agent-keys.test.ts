import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AGENT_TIERS,
  agentKeyDisplayPrefix,
  AGENT_KEY_PREFIX,
  bearerFromHeader,
  can,
  cleanIdempotencyKey,
  formatRunCode,
  generateAgentKeySecret,
  hashAgentKey,
  isAgentTier,
  parseRunCode,
  unauthenticatedBody,
  UNAUTHENTICATED_MESSAGE,
  verifyAgentKey,
} from "./agent-keys.ts";

test("secrets are recognisable, long and different each time", () => {
  const a = generateAgentKeySecret();
  const b = generateAgentKeySecret();
  assert.ok(a.startsWith(AGENT_KEY_PREFIX));
  assert.ok(a.length >= 40);
  assert.notEqual(a, b);
  assert.equal(agentKeyDisplayPrefix(a), a.slice(0, 8));
});

test("hash is sha256 hex and never the secret", () => {
  const s = generateAgentKeySecret();
  const h = hashAgentKey(s);
  assert.match(h, /^[0-9a-f]{64}$/);
  assert.ok(!h.includes(s));
});

test("verify accepts the right secret and rejects others", () => {
  const s = generateAgentKeySecret();
  const h = hashAgentKey(s);
  assert.equal(verifyAgentKey(s, h), true);
  assert.equal(verifyAgentKey(s + "x", h), false);
  assert.equal(verifyAgentKey("", h), false);
  assert.equal(verifyAgentKey(s, "short"), false);
});

test("tiers are a ladder", () => {
  assert.equal(can("read", "read"), true);
  assert.equal(can("read", "generate"), false);
  assert.equal(can("generate", "read"), true);
  assert.equal(can("generate", "staff"), false);
  assert.equal(can("staff", "generate"), true);
  assert.equal(can("admin", "read"), false);
  assert.equal(can(undefined, "read"), false);
  assert.equal(isAgentTier("staff"), true);
  assert.equal(isAgentTier("owner"), false);
});

test("the five tiers: the full ordering table", () => {
  const order = ["read", "generate", "review", "repair", "staff"] as const;
  assert.deepEqual([...AGENT_TIERS], [...order]);
  for (const [i, have] of order.entries()) {
    for (const [j, needed] of order.entries()) assert.equal(can(have, needed), i >= j, `${have} for ${needed}`);
  }
  for (const t of order) assert.equal(isAgentTier(t), true);
  assert.equal(isAgentTier("repairs"), false);
});

test("existing keys keep their meaning: read only looks, generate starts work, staff does everything", () => {
  assert.equal(can("read", "generate"), false);
  assert.equal(can("generate", "generate"), true);
  assert.equal(can("generate", "review"), false);
  assert.equal(can("generate", "staff"), false);
  assert.equal(can("staff", "review"), true);
  assert.equal(can("staff", "repair"), true);
  assert.equal(can("review", "staff"), false);
  assert.equal(can("repair", "staff"), false);
});

test("bearer header parsing", () => {
  const s = generateAgentKeySecret();
  assert.equal(bearerFromHeader(`Bearer ${s}`), s);
  assert.equal(bearerFromHeader(`bearer ${s}`), s);
  assert.equal(bearerFromHeader(s), null);
  assert.equal(bearerFromHeader("Bearer notours"), null);
  assert.equal(bearerFromHeader(`Basic ${s}`), null);
  assert.equal(bearerFromHeader(null), null);
});

test("run codes format and parse", () => {
  assert.equal(formatRunCode(42), "VS-0042");
  assert.equal(formatRunCode(12345), "VS-12345");
  assert.throws(() => formatRunCode(0));
  assert.equal(parseRunCode("vs-42"), "VS-0042");
  assert.equal(parseRunCode(" VS-0042 "), "VS-0042");
  assert.equal(parseRunCode("VS42"), "VS-0042");
  assert.equal(parseRunCode("VS-0"), null);
  assert.equal(parseRunCode("VS-abc"), null);
  assert.equal(parseRunCode("0042"), null);
});

test("idempotency keys are short plain text", () => {
  assert.equal(cleanIdempotencyKey(" abc-123 "), "abc-123");
  assert.equal(cleanIdempotencyKey(""), null);
  assert.equal(cleanIdempotencyKey("has space"), null);
  assert.equal(cleanIdempotencyKey("x".repeat(129)), null);
  assert.equal(cleanIdempotencyKey(5), null);
});

test("every unauthenticated case gets the same body and reveals nothing about keys", () => {
  // The cases (no header, malformed header, unknown, revoked, no keys at all) all end in no usable secret or no match,
  // and the server answers each with unauthenticatedBody().
  assert.equal(bearerFromHeader(null), null);
  assert.equal(bearerFromHeader("Basic abc"), null);
  assert.equal(bearerFromHeader("Bearer"), null);
  assert.deepEqual(unauthenticatedBody(), { error: UNAUTHENTICATED_MESSAGE });
  assert.match(UNAUTHENTICATED_MESSAGE, /Settings > Agent keys/);
  assert.doesNotMatch(UNAUTHENTICATED_MESSAGE, /no keys|invalid|revoked|unknown|wrong/i);
});
