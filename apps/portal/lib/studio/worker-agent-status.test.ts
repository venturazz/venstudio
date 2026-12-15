import test from "node:test";
import assert from "node:assert/strict";
import { parseWorkerAgentStatus, fullAgentReason } from "./worker-agent-status.ts";

test("parseWorkerAgentStatus accepts a report, a JSON string, and rejects anything malformed", () => {
  const ok = { profile: "muse-full", override: null, enabled: true };
  assert.deepEqual(parseWorkerAgentStatus(ok), ok);
  assert.deepEqual(parseWorkerAgentStatus(JSON.stringify(ok)), ok, "an early claim could store a JSON string in jsonb");
  assert.deepEqual(parseWorkerAgentStatus({ profile: null, override: "0", enabled: false }), { profile: null, override: "0", enabled: false });
  assert.equal(parseWorkerAgentStatus(null), null);
  assert.equal(parseWorkerAgentStatus(undefined), null);
  assert.equal(parseWorkerAgentStatus("{not json"), null);
  assert.equal(parseWorkerAgentStatus([1, 2]), null);
  assert.equal(parseWorkerAgentStatus({ profile: "muse-full", override: null }), null, "enabled must be present and boolean");
  assert.equal(parseWorkerAgentStatus({ profile: "other", override: null, enabled: true }), null);
  assert.equal(parseWorkerAgentStatus({ profile: null, override: 7, enabled: true }), null);
  assert.equal(parseWorkerAgentStatus({ profile: "muse-full", override: null, enabled: "yes" }), null);
});

test("fullAgentReason names the one unmet requirement, in order", () => {
  const name = "Muse_02";
  assert.match(fullAgentReason(name, "tick", { profile: "muse-full", override: null, enabled: false }) ?? "", /runs in tick mode; Full Agent needs hold mode/);
  assert.match(fullAgentReason(name, null, null) ?? "", /runs in an unknown mode/);
  assert.match(fullAgentReason(name, "hold", null) ?? "", /has not reported its Full Agent profile yet/);
  assert.match(fullAgentReason(name, "hold", { profile: "muse-full", override: "0", enabled: false }) ?? "", /VENSTUDIO_AGENT_TASKS=0 .*overrides the profile file/);
  assert.match(fullAgentReason(name, "hold", { profile: null, override: null, enabled: false }) ?? "", /no "muse-full" profile.*run\.sh profile --set muse-full --inbox-confirmed/);
  assert.match(fullAgentReason(name, "hold", { profile: "standard", override: null, enabled: false }) ?? "", /no "muse-full" profile/);
  assert.match(fullAgentReason(name, "hold", { profile: "muse-full", override: null, enabled: false }) ?? "", /look right; check its worker log/);
  assert.equal(fullAgentReason(name, "hold", { profile: "muse-full", override: null, enabled: true }), null, "on: no reason");
});
