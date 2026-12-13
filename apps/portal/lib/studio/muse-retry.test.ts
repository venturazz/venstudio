import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_SUCCESSOR_HOPS, cloneFailureOutcome, clonePayload, clonesOnRetry, requeueWouldApply, resolveSuccessor, supersededBy } from "./muse-retry.ts";
import { museProducePayload, museStagePoll } from "./muse-stage.ts";
import { facadePayload } from "./muse-facade.ts";

test("only the Muse tasks a run waits on are cloned on retry", () => {
  const measure = { width: 1080, height: 1920, fps: 30, durationSec: 30 } as never;
  assert.equal(clonesOnRetry({ type: "agent-task", payload: museProducePayload({ brief: "b", prompt: "p", runId: "r", project: "x", measure }) }), true);
  assert.equal(clonesOnRetry({ type: "agent-task", payload: { museStage: "script" } }), true);
  // A render, a picture work order and the owner's test task keep the plain requeue; so does any other job type.
  assert.equal(clonesOnRetry({ type: "agent-task", payload: { museRender: true, museStage: "render" } }), false);
  assert.equal(clonesOnRetry({ type: "agent-task", payload: { prompt: "a picture" } }), false);
  assert.equal(clonesOnRetry({ type: "render-video", payload: { museStage: "idea" } }), false);
});

test("a Muse facade attempt is cloned on retry; renders and the owner's test task still are not", () => {
  const files = [{ name: "OBJECTIVE.md", text: "o" }];
  const facade = facadePayload({ taskId: "0b0e6c55-3a4f-4d55-9a57-9d1d2f9f0a11", code: "MU-0001", type: "general", runId: null, files });
  assert.equal(clonesOnRetry({ type: "agent-task", payload: facade }), true);
  // The marker without a real task id is not a facade task.
  assert.equal(clonesOnRetry({ type: "agent-task", payload: { ...facade, facadeTaskId: "nope" } }), false);
  assert.equal(clonesOnRetry({ type: "render-video", payload: facade }), false);
  assert.equal(clonesOnRetry({ type: "agent-task", payload: { ...facade, museRender: true } }), false);
  assert.equal(clonesOnRetry({ type: "agent-task", payload: { museTest: "json", prompt: "test" } }), false);
  assert.equal(cloneFailureOutcome({ type: "agent-task", payload: facade }, "db down").action, "fail");
});

test("a clone happens exactly when the job would have been requeued", () => {
  const j = { retryable: true, attempts: 1, maxAttempts: 3, cancelRequested: false };
  assert.equal(requeueWouldApply(j), true);
  assert.equal(requeueWouldApply({ ...j, retryable: false }), false);
  assert.equal(requeueWouldApply({ ...j, attempts: 3 }), false);
  assert.equal(requeueWouldApply({ ...j, cancelRequested: true }), false);
});

test("the clone payload is a copy that names the job it replaces", () => {
  const old = { museStage: "idea", context: [{ name: "BRIEF.md", text: "b" }] };
  const copy = clonePayload(old, "job-1");
  assert.deepEqual(copy, { ...old, retryOf: "job-1" });
  assert.equal("retryOf" in old, false);
});

test("the clone of a revision keeps the workspace it restores (run workspace, worker 0.25.0)", () => {
  const art = "aaaaaaaa-1111-4111-8111-000000000001";
  const old = {
    museStage: "facade",
    facadeTaskId: "bbbbbbbb-1111-4111-8111-000000000001",
    inputs: [art],
    inputFiles: [{ assetId: art, name: "workspace.json" }],
    workspace: { upload: true, restore: { artifactId: art, sha256: "a".repeat(64), attempt: 1, fromJobId: "cccccccc-1111-4111-8111-000000000001" } },
  };
  const copy = clonePayload(old, "job-1");
  assert.deepEqual(copy.inputs, old.inputs);
  assert.deepEqual(copy.inputFiles, old.inputFiles);
  assert.deepEqual(copy.workspace, old.workspace);
  assert.deepEqual(copy, { ...old, retryOf: "job-1" });
});

test("supersededBy reads only a non-empty string id from a result", () => {
  assert.equal(supersededBy({ supersededBy: "b" }), "b");
  assert.equal(supersededBy({ supersededBy: "" }), null);
  assert.equal(supersededBy({ supersededBy: 4 }), null);
  assert.equal(supersededBy(null), null);
  assert.equal(supersededBy([]), null);
  assert.equal(supersededBy({ other: 1 }), null);
});

const store = (rows: Record<string, unknown>) => async (id: string) => (id in rows ? rows[id] : undefined);

test("a superseded job resolves to the end of its chain", async () => {
  const load = store({ a: { supersededBy: "b" }, b: { supersededBy: "c" }, c: null });
  assert.equal(await resolveSuccessor("a", load), "c");
  assert.equal(await resolveSuccessor("c", load), "c");
  assert.equal(await resolveSuccessor("a", store({ a: null })), "a");
});

test("a missing successor, a loop and a runaway chain stop the walk", async () => {
  assert.equal(await resolveSuccessor("a", store({ a: { supersededBy: "gone" } })), "a");
  assert.equal(await resolveSuccessor("a", store({ a: { supersededBy: "b" }, b: { supersededBy: "a" } })), "b");
  const long: Record<string, unknown> = {};
  for (let i = 0; i < 40; i++) long[`j${i}`] = { supersededBy: `j${i + 1}` };
  long.j40 = null;
  assert.equal(await resolveSuccessor("j0", store(long)), `j${MAX_SUCCESSOR_HOPS}`);
});

test("a cancelled original is not what the stage reports once it has a successor", async () => {
  const rows = { old: { supersededBy: "new" }, new: null };
  const status: Record<string, string> = { old: "cancelled", new: "running" };
  const id = await resolveSuccessor("old", store(rows));
  assert.equal(id, "new");
  assert.deepEqual(museStagePoll({ status: status[id], error: null, createdAt: new Date() }), { kind: "wait", text: "Muse is working on this step" });
  // Without the link a cancelled job is still an error, as before.
  assert.equal(museStagePoll({ status: "cancelled", error: null, createdAt: new Date() }).kind, "error");
});

test("a Muse task whose clone failed is failed with a clear error, other jobs keep the requeue", () => {
  const muse = { type: "agent-task", payload: { museStage: "script" } };
  const out = cloneFailureOutcome(muse, "connection\n terminated");
  assert.equal(out.action, "fail");
  assert.equal(out.action === "fail" && out.error, "Worker stopped responding and a new attempt could not be created: connection terminated");
  assert.deepEqual(cloneFailureOutcome({ type: "agent-task", payload: { museRender: true, museStage: "render" } }, "x"), { action: "requeue" });
  assert.deepEqual(cloneFailureOutcome({ type: "render", payload: {} }, "x"), { action: "requeue" });
  const long = cloneFailureOutcome(muse, "e".repeat(900));
  assert.ok(long.action === "fail" && long.error.length < 300);
});
