/**
 * Run workspace, pure part (worker 0.25.0): the worker's manifest, the payload keys that keep and restore a
 * workspace, and the names agents see in listings.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  artifactRole,
  parseWorkspaceManifest,
  payloadForWorker,
  PRODUCE_JOB_KEY,
  produceJobOf,
  restoredWorkspaceOf,
  RUN_WORKSPACE_CAPABILITY,
  RUN_WORKSPACE_WORKER_VERSION,
  WORKSPACE_ARTIFACT,
  withWorkspaceRestore,
  workspaceArtifactLine,
  workspaceAttemptOf,
  workspaceRestorePayload,
  workspaceUploadFlag,
} from "./run-workspace.ts";

const ART = "aaaaaaaa-1111-4111-8111-000000000001";
const JOB = "bbbbbbbb-1111-4111-8111-000000000001";
const SHA = "a".repeat(64);
const WS = { artifactId: ART, sha256: SHA, attempt: 2, jobId: JOB };

test("the names match the worker", () => {
  assert.equal(WORKSPACE_ARTIFACT, "agent-workspace.json");
  assert.equal(RUN_WORKSPACE_CAPABILITY, "run-workspace");
  assert.equal(RUN_WORKSPACE_WORKER_VERSION, "0.25.0");
});

test("parseWorkspaceManifest reads the worker's result.workspace and refuses anything else", () => {
  const good = {
    workspace: {
      name: "workspace.json",
      files: [
        { path: "out/index.html", bytes: 10, sha256: "b".repeat(64), encoding: "utf8" },
        { path: "measure/stills/a.png", bytes: 20, sha256: "c".repeat(64), encoding: "base64" },
      ],
      bytes: 30,
      sha256: SHA,
      skipped: 1,
    },
  };
  const m = parseWorkspaceManifest(good);
  assert.deepEqual(m && { files: m.files, bytes: m.bytes, sha256: m.sha256, skipped: m.skipped }, { files: 2, bytes: 30, sha256: SHA, skipped: 1 });
  assert.equal(m?.list[1].encoding, "base64");
  assert.equal(parseWorkspaceManifest({ workspace: { skipped: "portal said 413" } }), null);
  assert.equal(parseWorkspaceManifest({}), null);
  assert.equal(parseWorkspaceManifest(null), null);
  assert.equal(parseWorkspaceManifest({ workspace: { ...good.workspace, sha256: "nothex" } }), null);
  assert.equal(parseWorkspaceManifest({ workspace: { ...good.workspace, files: [] } }), null);
  assert.equal(parseWorkspaceManifest({ workspace: { ...good.workspace, bytes: 17 * 1024 * 1024 } }), null);
  assert.equal(parseWorkspaceManifest({ workspace: { ...good.workspace, files: Array.from({ length: 201 }, () => good.workspace.files[0]) } }), null);
  assert.equal(parseWorkspaceManifest({ workspace: { ...good.workspace, files: [{ path: "x", bytes: -1, sha256: SHA }] } }), null);
});

test("the payload keys: keep always, restore names the artifact as in/workspace.json with its sha256", () => {
  assert.deepEqual(workspaceUploadFlag(), { workspace: { upload: true } });
  assert.deepEqual(workspaceRestorePayload(WS), {
    inputs: [ART],
    inputFiles: [{ assetId: ART, name: "workspace.json" }],
    workspace: { upload: true, restore: { artifactId: ART, sha256: SHA, attempt: 2, fromJobId: JOB } },
  });
});

test("withWorkspaceRestore keeps the inputs a payload has and refuses what the worker would not take", () => {
  const other = "cccccccc-1111-4111-8111-000000000001";
  const base = { inputs: [other], inputFiles: [{ assetId: other, name: "ref.png" }], prompt: "p" };
  const merged = withWorkspaceRestore(base, WS);
  assert.deepEqual(merged.inputs, [other, ART]);
  assert.deepEqual(merged.inputFiles, [{ assetId: other, name: "ref.png" }, { assetId: ART, name: "workspace.json" }]);
  assert.deepEqual(restoredWorkspaceOf(merged), { artifactId: ART, sha256: SHA, attempt: 2 });
  assert.deepEqual(base.inputs, [other], "the payload is not changed");
  // No workspace, a bad one, full inputs or a name already taken: only the upload flag.
  assert.deepEqual(withWorkspaceRestore({ inputs: [] }, null), { inputs: [], workspace: { upload: true } });
  assert.deepEqual(withWorkspaceRestore({ inputs: [] }, { ...WS, sha256: "x" }), { inputs: [], workspace: { upload: true } });
  assert.deepEqual(withWorkspaceRestore({ inputs: [] }, { ...WS, attempt: 0 }), { inputs: [], workspace: { upload: true } });
  const full = { inputs: Array.from({ length: 10 }, (_, i) => `cccccccc-1111-4111-8111-00000000000${i}`) };
  assert.equal(restoredWorkspaceOf(withWorkspaceRestore(full, WS)), null);
  assert.equal(restoredWorkspaceOf(withWorkspaceRestore({ inputs: [other], inputFiles: [{ assetId: other, name: "workspace.json" }] }, WS)), null);
  assert.equal(restoredWorkspaceOf(withWorkspaceRestore({ inputs: [ART] }, WS)), null);
  assert.equal(restoredWorkspaceOf({}), null);
});

test("artifactRole names the workspace, the page, videos, stills and result.json", () => {
  assert.equal(artifactRole("agent-workspace.json", "application/json"), "workspace");
  assert.equal(artifactRole("agent-page.json"), "page");
  assert.equal(artifactRole("agent-result.json"), "result");
  assert.equal(artifactRole("agent-video.mp4"), "video");
  assert.equal(artifactRole("x.bin", "video/webm"), "video");
  assert.equal(artifactRole("agent-still.jpg"), "still");
  assert.equal(artifactRole("frame", "image/png"), "still");
  assert.equal(artifactRole("qc.json", "application/json"), "file");
});

test("workspaceArtifactLine gives an agent download path, and the attempt of a facade job comes from its payload", () => {
  const line = workspaceArtifactLine({ artifactId: ART, attempt: 2, files: 5, bytes: 100, sha256: SHA, createdAt: new Date("2026-12-15T00:00:00Z") });
  assert.deepEqual(line, { kind: "workspace", id: ART, name: WORKSPACE_ARTIFACT, attempt: 2, files: 5, bytes: 100, sha256: SHA, url: `/api/agent/artifacts/${ART}`, createdAt: "2026-12-15T00:00:00.000Z" });
  assert.equal(workspaceAttemptOf({ facadeAttempt: 3 }), 3);
  assert.equal(workspaceAttemptOf({}), 1);
  assert.equal(workspaceAttemptOf({ facadeAttempt: "2" }, 0), 0);
});

test("payloadForWorker: an older worker gets no restore keys, a 0.25.0 worker gets the payload as stored", () => {
  const stored = withWorkspaceRestore({ inputs: ["cccccccc-1111-4111-8111-000000000001"], inputFiles: [{ assetId: "cccccccc-1111-4111-8111-000000000001", name: "ref.png" }], runId: "r" }, WS);
  const copy = structuredClone(stored);
  assert.equal(payloadForWorker(stored, ["echo", RUN_WORKSPACE_CAPABILITY]), stored);
  const old = payloadForWorker(stored, ["echo", "muse-agent"]);
  assert.deepEqual(old.inputs, ["cccccccc-1111-4111-8111-000000000001"]);
  assert.deepEqual(old.inputFiles, [{ assetId: "cccccccc-1111-4111-8111-000000000001", name: "ref.png" }]);
  assert.deepEqual(old.workspace, { upload: true });
  assert.equal(old.runId, "r");
  assert.deepEqual(stored, copy, "the stored payload is not changed");
  // Nothing to take out: the same object back.
  const plain = { inputs: [], workspace: { upload: true } };
  assert.equal(payloadForWorker(plain, []), plain);
});

test("produceJobOf reads the job that made a produce version, and nothing from an older output", () => {
  assert.equal(PRODUCE_JOB_KEY, "produceJobId");
  assert.equal(produceJobOf({ produce: {}, produceJobId: JOB }), JOB);
  assert.equal(produceJobOf({ produceJobId: JOB.toUpperCase() }), JOB);
  // An output written before the link: no job, so the revision restores nothing and works from the summary.
  assert.equal(produceJobOf({ produce: {}, chosenIdea: {} }), null);
  assert.equal(produceJobOf({ produceJobId: "not-a-uuid" }), null);
  assert.equal(produceJobOf({ produceJobId: 7 }), null);
  assert.equal(produceJobOf(null), null);
  assert.equal(produceJobOf([JOB]), null);
});
