import assert from "node:assert/strict";
import { test } from "node:test";
import type { RuntimeReport } from "../../../../packages/protocol/src/index.ts";
import { parseWorkerRuntimeStatus, runtimeGapNote, staleInboxNote } from "./worker-runtime.ts";

const base: RuntimeReport = {
  mode: "hold",
  scheduler: "cron",
  agentWake: true,
  wakeMechanism: "command",
  wakeLastAt: null,
  wakeLastError: null,
  waiting: 0,
};

test("an older worker that reports nothing has no note", () => {
  assert.equal(parseWorkerRuntimeStatus(null), null);
  assert.equal(runtimeGapNote(null, { agentEnabled: true }), "");
  assert.equal(staleInboxNote(null), "");
});

test("a stored report round-trips, and junk is refused rather than half-read", () => {
  assert.deepEqual(parseWorkerRuntimeStatus({ ...base, waiting: 2 }), { ...base, waiting: 2 });
  assert.equal(parseWorkerRuntimeStatus({ ...base, scheduler: "launchd" }), null);
  assert.equal(parseWorkerRuntimeStatus({ ...base, mode: "standby" }), null);
  assert.equal(parseWorkerRuntimeStatus({ ...base, agentWake: "yes" }), null);
});

test("a 0.40.0 report keeps the mechanism absent instead of inventing 'none'", () => {
  const older = { mode: "hold", scheduler: "cron", agentWake: false, wakeLastAt: null, wakeLastError: null, waiting: 0 };
  const parsed = parseWorkerRuntimeStatus(older);
  assert.ok(parsed);
  assert.equal("wakeMechanism" in parsed, false, "'not reported' must not read as 'nothing wakes this machine'");
  assert.equal(runtimeGapNote(parsed, { agentEnabled: false }), "");
});

test("a Muse VM with a healthy hook says nothing, however many capabilities it has", () => {
  const muse = { ...base, agentWake: false, wakeMechanism: "muse-hook" as const, hookId: "venstudio-inbox", hookEnabled: true, lastHookPoll: "2026-12-17T07:41:00.000Z" };
  assert.equal(runtimeGapNote(muse, { agentEnabled: true }), "");
});

test("a hook that nothing the worker can see runs is only a fault when work is waiting", () => {
  const quiet = { ...base, agentWake: false, wakeMechanism: "muse-hook" as const, hookId: "venstudio-inbox", hookEnabled: false };
  assert.equal(runtimeGapNote(quiet, { agentEnabled: true }), "", "an agent scheduling its own hook is not a fault");
  const busy = { ...quiet, waiting: 3 };
  assert.match(runtimeGapNote(busy, { agentEnabled: true }), /3 tasks waiting and no proof the hook runs/);
});

test("waiting tasks with no mechanism at all is the loudest thing the page can say", () => {
  const note = runtimeGapNote({ ...base, agentWake: false, wakeMechanism: "none", waiting: 2 }, { agentEnabled: true });
  assert.match(note, /2 tasks waiting in inbox\//);
  assert.match(note, /no wake mechanism/);
});

test("an agent-enabled worker with no mechanism is told which two things it could install", () => {
  const note = runtimeGapNote({ ...base, agentWake: false, wakeMechanism: "none" }, { agentEnabled: true });
  assert.match(note, /no wake mechanism here/);
  assert.match(note, /--inbox-hook/);
});

test("a failing wake command names its own error", () => {
  const note = runtimeGapNote({ ...base, wakeLastError: "claude: command not found" }, { agentEnabled: true });
  assert.match(note, /claude: command not found/);
});

test("hold mode with nothing to start it is the silent worker, and is named", () => {
  const note = runtimeGapNote({ ...base, scheduler: "none", agentWake: false, wakeMechanism: "none" }, { agentEnabled: false });
  assert.match(note, /no scheduler runs this worker/);
});

test("a healthy daemon says nothing, and a hold worker started by cron says nothing either", () => {
  assert.equal(runtimeGapNote({ ...base, mode: "daemon", scheduler: "systemd" }, { agentEnabled: true }), "");
  assert.equal(runtimeGapNote(base, { agentEnabled: true }), "");
});

test("stale folders are said quietly, with the count and the way to retire them", () => {
  assert.equal(staleInboxNote({ ...base, staleInboxTasks: 0 }), "");
  assert.equal(staleInboxNote({ ...base }), "");
  const nine = staleInboxNote({ ...base, staleInboxTasks: 9 });
  assert.match(nine, /^9 stale inbox folders/);
  assert.match(nine, /venstudio-inbox-archive\.sh --write/);
  assert.match(staleInboxNote({ ...base, staleInboxTasks: 1 }), /^1 stale inbox folder /);
});

test("stale folders are not a gap, so they never make the page shout", () => {
  const status = { ...base, mode: "daemon" as const, scheduler: "systemd" as const, staleInboxTasks: 9 };
  assert.equal(runtimeGapNote(status, { agentEnabled: true }), "");
  assert.match(staleInboxNote(status), /9 stale inbox folders/);
});
