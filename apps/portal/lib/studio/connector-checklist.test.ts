import { test } from "node:test";
import assert from "node:assert/strict";
import { connectorChecklist, connectorStatus, newestUse, type ChecklistInput } from "./connector-checklist.ts";

const NOW = new Date("2026-12-20T12:00:00Z");
const base: ChecklistInput = { workerStatus: "active", workerVersion: "0.45.0", readinessState: "ready", readinessReason: null, liveKeys: [], now: NOW };
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000);

test("status: no key, never used, connected, idle", () => {
  assert.equal(connectorStatus([], NOW), "no-key");
  assert.equal(connectorStatus([{ lastUsedAt: null }], NOW), "never-used");
  assert.equal(connectorStatus([{ lastUsedAt: null }, { lastUsedAt: daysAgo(1) }], NOW), "connected");
  assert.equal(connectorStatus([{ lastUsedAt: daysAgo(20) }], NOW), "idle");
  assert.equal(newestUse([{ lastUsedAt: daysAgo(5) }, { lastUsedAt: daysAgo(2) }])?.getTime(), daysAgo(2).getTime());
});

test("next action: not ready comes before any connector step", () => {
  const c = connectorChecklist({ ...base, readinessState: "degraded", readinessReason: "no browser", liveKeys: [] });
  assert.match(c.nextAction, /ready first: no browser/);
  assert.equal(c.items[1]?.done, false);
});

test("next action follows the connector state when the worker is ready", () => {
  assert.match(connectorChecklist(base).nextAction, /Create a connector key/);
  assert.match(connectorChecklist({ ...base, liveKeys: [{ lastUsedAt: null }] }).nextAction, /whoami/);
  assert.match(connectorChecklist({ ...base, liveKeys: [{ lastUsedAt: daysAgo(30) }] }).nextAction, /still works/);
  const ok = connectorChecklist({ ...base, liveKeys: [{ lastUsedAt: new Date(NOW.getTime() - 30 * 60_000) }] });
  assert.match(ok.nextAction, /Nothing to do/);
  assert.match(ok.statusLabel, /Connected, last used 30 min ago/);
});

test("a revoked worker has one next action: enroll a new one", () => {
  const c = connectorChecklist({ ...base, workerStatus: "revoked", liveKeys: [{ lastUsedAt: null }] });
  assert.match(c.nextAction, /revoked/);
  assert.equal(c.items[0]?.done, false);
});

test("an older worker is told in the checklist, not blocked", () => {
  const c = connectorChecklist({ ...base, workerVersion: "0.44.0" });
  assert.equal(c.items[4]?.done, false);
  assert.match(c.items[4]?.label ?? "", /0\.45\.0/);
  assert.equal(connectorChecklist({ ...base, workerVersion: null }).items[4]?.done, true);
});

test("there is always exactly one next action line", () => {
  for (const keys of [[], [{ lastUsedAt: null }], [{ lastUsedAt: daysAgo(1) }]]) {
    assert.equal(typeof connectorChecklist({ ...base, liveKeys: keys }).nextAction, "string");
  }
});
