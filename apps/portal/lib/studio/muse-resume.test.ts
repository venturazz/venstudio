import { test } from "node:test";
import assert from "node:assert/strict";
import { decideLocalDone } from "./muse-resume.ts";

test("a job the portal already has as succeeded is acknowledged", () => {
  assert.equal(decideLocalDone({ status: "succeeded", supersededBy: null, workerIsOwner: false }).kind, "accepted");
});

test("a job that will be claimed again, or runs here, uploads through the normal path", () => {
  assert.equal(decideLocalDone({ status: "queued", supersededBy: null, workerIsOwner: false }).kind, "pending");
  assert.equal(decideLocalDone({ status: "running", supersededBy: null, workerIsOwner: true }).kind, "pending");
});

test("a job running on another worker, or one handed to a clone, is not completed late", () => {
  assert.equal(decideLocalDone({ status: "running", supersededBy: null, workerIsOwner: false }).kind, "stale");
  const s = decideLocalDone({ status: "cancelled", supersededBy: "job-2", workerIsOwner: false });
  assert.equal(s.kind, "stale");
  assert.match(s.message, /never uploaded/);
  assert.match(s.message, /job-2/);
  assert.equal(decideLocalDone({ status: "failed", supersededBy: null, workerIsOwner: false }).kind, "stale");
});
