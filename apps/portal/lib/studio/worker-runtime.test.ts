import assert from "node:assert/strict";
import { test } from "node:test";
import type { RuntimeReport } from "../../../../packages/protocol/src/index.ts";
import { parseWorkerRuntimeStatus, runtimeGapNote } from "./worker-runtime.ts";

const base: RuntimeReport = {
  mode: "hold",
  scheduler: "cron",
  agentWake: true,
  wakeLastAt: null,
  wakeLastError: null,
  waiting: 0,
};

test("an older worker that reports nothing has no note", () => {
  assert.equal(parseWorkerRuntimeStatus(null), null);
  assert.equal(runtimeGapNote(null, { agentEnabled: true }), "");
});

test("a stored report round-trips, and junk is refused rather than half-read", () => {
  assert.deepEqual(parseWorkerRuntimeStatus({ ...base, waiting: 2 }), { ...base, waiting: 2 });
  assert.equal(parseWorkerRuntimeStatus({ ...base, scheduler: "launchd" }), null);
  assert.equal(parseWorkerRuntimeStatus({ ...base, mode: "standby" }), null);
  assert.equal(parseWorkerRuntimeStatus({ ...base, agentWake: "yes" }), null);
});

test("waiting tasks with no wake command is the loudest thing the page can say", () => {
  const note = runtimeGapNote({ ...base, agentWake: false, waiting: 2 }, { agentEnabled: true });
  assert.match(note, /2 tasks waiting in inbox\//);
  assert.match(note, /--agent-wake/);
});

test("an agent-enabled worker with no wake command is told what to reinstall with", () => {
  const note = runtimeGapNote({ ...base, agentWake: false }, { agentEnabled: true });
  assert.match(note, /nothing starts the agent here/);
  assert.match(note, /--systemd --agent-wake/);
});

test("a failing wake command names its own error", () => {
  const note = runtimeGapNote({ ...base, wakeLastError: "claude: command not found" }, { agentEnabled: true });
  assert.match(note, /claude: command not found/);
});

test("hold mode with nothing to start it is the silent worker, and is named", () => {
  const note = runtimeGapNote({ ...base, scheduler: "none", agentWake: false }, { agentEnabled: false });
  assert.match(note, /no scheduler runs this worker/);
});

test("a healthy daemon says nothing, and a hold worker started by cron says nothing either", () => {
  assert.equal(runtimeGapNote({ ...base, mode: "daemon", scheduler: "systemd" }, { agentEnabled: true }), "");
  assert.equal(runtimeGapNote(base, { agentEnabled: true }), "");
});