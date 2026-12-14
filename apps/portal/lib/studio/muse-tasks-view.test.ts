import { test } from "node:test";
import assert from "node:assert/strict";
import { createdByLabel, matchesFilter, parseTaskFilter, quietHint, shapeTaskList, taskTitle, type TaskListInput } from "./muse-tasks-view.ts";
import { FACADE_STATES } from "./muse-facade.ts";

const NOW = new Date("2026-12-20T12:00:00Z");
const task = (over: Partial<TaskListInput>): TaskListInput => ({
  code: "MU-0001",
  type: "research",
  objective: "Find ideas\nsecond line",
  status: "queued",
  message: "Queued",
  attempt: 1,
  runCode: null,
  createdAt: "2026-12-20T10:00:00.000Z",
  updatedAt: "2026-12-20T10:00:00.000Z",
  hasResult: false,
  ...over,
});

test("filter: unknown input is all, each filter picks its states", () => {
  assert.equal(parseTaskFilter("nope"), "all");
  assert.equal(parseTaskFilter(undefined), "all");
  assert.equal(parseTaskFilter("needs_input"), "needs_input");
  assert.ok(matchesFilter("working", "active"));
  assert.ok(matchesFilter("blocked", "active"));
  assert.ok(!matchesFilter("done", "active"));
  assert.ok(matchesFilter("timed_out", "failed"));
  assert.ok(matchesFilter("failed", "failed"));
  assert.ok(!matchesFilter("needs_input", "failed"));
  assert.ok(matchesFilter("cancelled", "cancelled"));
  for (const s of FACADE_STATES) assert.ok(matchesFilter(s, "all"));
});

test("created by: a portal user, an agent key, or unknown", () => {
  assert.equal(createdByLabel({ userName: "Ana" }), "Ana (portal)");
  assert.equal(createdByLabel({ keyName: "hermes" }), "hermes (agent key)");
  assert.equal(createdByLabel({ userName: "Ana", keyName: "hermes" }), "Ana (portal)");
  assert.equal(createdByLabel({}), "Unknown");
});

test("quiet hint: only claimed or working tasks with no progress for the limit", () => {
  const old = "2026-12-20T11:00:00Z";
  assert.match(quietHint({ status: "working", lastProgressAt: old, now: NOW }) ?? "", /No progress for 60 minutes/);
  assert.match(quietHint({ status: "claimed", lastProgressAt: old, now: NOW }) ?? "", /not a failure/);
  assert.equal(quietHint({ status: "working", lastProgressAt: "2026-12-20T11:45:00Z", now: NOW }), null);
  assert.equal(quietHint({ status: "working", lastProgressAt: "2026-12-20T11:30:00Z", now: NOW }) !== null, true);
  for (const s of ["queued", "done", "needs_input", "failed", "blocked", "verifying"] as const) assert.equal(quietHint({ status: s, lastProgressAt: old, now: NOW }), null);
  assert.equal(quietHint({ status: "working", lastProgressAt: null, now: NOW }), null);
  assert.equal(quietHint({ status: "working", lastProgressAt: "not a date", now: NOW }), null);
});

test("title is the first line, cut to fit", () => {
  assert.equal(taskTitle("Find ideas\nmore"), "Find ideas");
  assert.equal(taskTitle("x".repeat(200)).length, 100);
});

test("list: filtered, newest first, counts what waits for the owner", () => {
  const rows = [
    task({ code: "MU-0001", createdAt: "2026-12-20T09:00:00.000Z", status: "done", hasResult: true, userName: "Ana" }),
    task({ code: "MU-0002", createdAt: "2026-12-20T10:00:00.000Z", status: "needs_input", keyName: "hermes" }),
    task({ code: "MU-0003", createdAt: "2026-12-20T11:00:00.000Z", status: "working", updatedAt: "2026-12-20T10:00:00.000Z" }),
  ];
  const all = shapeTaskList(rows, "all", NOW);
  assert.deepEqual(all.rows.map((r) => r.code), ["MU-0003", "MU-0002", "MU-0001"]);
  assert.equal(all.waitingForYou, 1);
  assert.equal(all.total, 3);
  assert.equal(all.rows[2]!.createdBy, "Ana (portal)");
  assert.equal(all.rows[1]!.createdBy, "hermes (agent key)");
  assert.match(all.rows[0]!.quiet ?? "", /No progress/);
  assert.equal(all.rows[1]!.quiet, null);
  assert.deepEqual(shapeTaskList(rows, "needs_input", NOW).rows.map((r) => r.code), ["MU-0002"]);
  assert.deepEqual(shapeTaskList(rows, "active", NOW).rows.map((r) => r.code), ["MU-0003"]);
  assert.equal(shapeTaskList(rows, "done", NOW).waitingForYou, 1);
});
