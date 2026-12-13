import { test } from "node:test";
import assert from "node:assert/strict";
import { summarizeWorker, type WorkerSummaryInput } from "./worker-summary.ts";

const base: WorkerSummaryInput = { presence: "online", status: "active", version: "0.23.0", latest: "0.23.0", currentTask: null, runningCount: 0, environments: [], hasRenderer: true };

test("an online, current worker is fine and needs nothing", () => {
  const s = summarizeWorker(base);
  assert.equal(s.tone, "ok");
  assert.match(s.state, /Online and free/);
  assert.deepEqual(s.facts, ["v0.23.0, up to date"]);
  assert.equal(s.action, "");
});

test("a working worker names the task and extra ones", () => {
  assert.equal(summarizeWorker({ ...base, presence: "working", currentTask: "Muse agent task", runningCount: 1 }).state, "Working now: Muse agent task.");
  assert.match(summarizeWorker({ ...base, presence: "working", currentTask: "Muse agent task", runningCount: 3 }).state, /\(\+2 more\)/);
});

test("sleeping is normal; offline and never-seen say what to do", () => {
  assert.equal(summarizeWorker({ ...base, presence: "sleeping" }).tone, "neutral");
  assert.equal(summarizeWorker({ ...base, presence: "sleeping" }).action, "");
  const off = summarizeWorker({ ...base, presence: "offline" });
  assert.equal(off.tone, "danger");
  assert.match(off.action, /run-now message/);
  assert.match(summarizeWorker({ ...base, presence: "never" }).action, /setup chat/);
});

test("version: behind, unknown, unparseable", () => {
  assert.deepEqual(summarizeWorker({ ...base, version: "0.20.0" }).facts, ["v0.20.0, behind v0.23.0"]);
  assert.deepEqual(summarizeWorker({ ...base, version: null }).facts, ["version not reported yet"]);
  assert.deepEqual(summarizeWorker({ ...base, version: "weird" }).facts, ["vweird"]);
});

test("environments are counted and a failing one turns the worker to a warning", () => {
  const s = summarizeWorker({ ...base, environments: [{ status: "ready" }, { status: "ready" }, { status: "failed" }, { status: "installing" }] });
  assert.ok(s.facts.includes("environments: 2 ready, 1 installing, 1 failing"));
  assert.equal(s.tone, "warn");
  assert.match(s.action, /failing/);
  // Offline stays danger even with a failing environment.
  assert.equal(summarizeWorker({ ...base, presence: "offline", environments: [{ status: "failed" }] }).tone, "danger");
});

test("worker 0.23.1: skipped (unsupported) environments are shown but never count as failing", () => {
  const s = summarizeWorker({ ...base, environments: [{ status: "ready" }, { status: "unsupported" }, { status: "unsupported" }] });
  assert.ok(s.facts.includes("environments: 1 ready, 2 skipped on this worker"), JSON.stringify(s.facts));
  assert.equal(s.tone, "ok");
  assert.equal(s.action, "");
});

test("a missing renderer is stated; draining and revoked are explicit", () => {
  assert.ok(summarizeWorker({ ...base, hasRenderer: false }).facts.includes("no Remotion renderer"));
  const d = summarizeWorker({ ...base, status: "draining" });
  assert.match(d.state, /^Draining/);
  assert.match(d.action, /Resume/);
  const r = summarizeWorker({ ...base, status: "revoked" });
  assert.equal(r.tone, "neutral");
  assert.deepEqual(r.facts, []);
});
