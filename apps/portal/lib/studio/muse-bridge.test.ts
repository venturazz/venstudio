import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BRIDGE_LIMITS,
  BRIDGE_TOOLS,
  BRIDGE_WRITE_TOOLS,
  artifactLine,
  blockerEventMessage,
  bridgeLifetimeSec,
  bridgeSupported,
  bridgeTokenFromHeader,
  canWrite,
  currentBlockers,
  decideBridgeAccess,
  hashBridgeToken,
  isBridgeTool,
  mayFetchArtifact,
  newBridgeToken,
  parseBlocker,
  parseBlockerArgs,
  parseProgressArgs,
  progressEvent,
  facadeTaskScope,
  runScope,
  shapeRunSnapshot,
  shouldIssueBridge,
  summarizeConfig,
} from "./muse-bridge.ts";

const NOW = new Date("2026-12-12T10:00:00Z");
const in1h = new Date(NOW.getTime() + 3600_000);
const running = { status: "running", expiresAt: in1h, cancelRequested: false, calls: 1 };

test("a token is random, marked, and only its hash is kept", () => {
  const a = newBridgeToken();
  const b = newBridgeToken();
  assert.match(a, /^vsb_[A-Za-z0-9_-]{43}$/);
  assert.notEqual(a, b);
  assert.match(hashBridgeToken(a), /^[0-9a-f]{64}$/);
  assert.equal(hashBridgeToken(a).includes(a), false);
  assert.equal(hashBridgeToken(a), hashBridgeToken(a));
});

test("only a bridge-shaped bearer token is read; an agent key or worker token is not", () => {
  const t = newBridgeToken();
  assert.equal(bridgeTokenFromHeader(`Bearer ${t}`), t);
  assert.equal(bridgeTokenFromHeader(`bearer ${t}`), t);
  assert.equal(bridgeTokenFromHeader("Bearer vsk_" + "a".repeat(43)), null);
  assert.equal(bridgeTokenFromHeader("Bearer " + "x".repeat(64)), null);
  assert.equal(bridgeTokenFromHeader(`Basic ${t}`), null);
  assert.equal(bridgeTokenFromHeader(null), null);
});

test("the portal makes a token only for an agent-task on a worker that has the bridge", () => {
  assert.equal(bridgeSupported("0.22.0"), true);
  assert.equal(bridgeSupported("0.21.0"), false);
  assert.equal(bridgeSupported("1.0.0"), true);
  assert.equal(bridgeSupported(null), false);
  assert.equal(bridgeSupported("garbage"), false);
  assert.equal(shouldIssueBridge({ type: "agent-task" }, "0.22.0"), true);
  assert.equal(shouldIssueBridge({ type: "agent-task" }, "0.21.0"), false);
  assert.equal(shouldIssueBridge({ type: "render-video" }, "0.22.0"), false);
});

test("a token lives as long as the task waits plus a margin, never more than five hours", () => {
  assert.equal(bridgeLifetimeSec({}), 2400 + 1800);
  assert.equal(bridgeLifetimeSec({ timeoutSec: 3 * 3600 }), 3 * 3600 + 1800);
  assert.equal(bridgeLifetimeSec({ timeoutSec: 4 * 3600 }), 4 * 3600 + 1800);
  assert.equal(bridgeLifetimeSec({ timeoutSec: 99 * 3600 }), 5 * 3600);
  assert.equal(bridgeLifetimeSec({ timeoutSec: "soon" }), 2400 + 1800);
});

test("access: unknown or expired is 401, a task that is not running is 409, too many calls is 429", () => {
  assert.deepEqual(decideBridgeAccess(running, NOW), { ok: true });
  assert.equal(decideBridgeAccess(null, NOW).ok, false);
  const unknown = decideBridgeAccess(null, NOW);
  assert.equal(!unknown.ok && unknown.status, 401);
  const expired = decideBridgeAccess({ ...running, expiresAt: new Date(NOW.getTime() - 1) }, NOW);
  assert.equal(!expired.ok && expired.status, 401);
  assert.equal(decideBridgeAccess({ ...running, expiresAt: null }, NOW).ok, false);
  for (const status of ["succeeded", "failed", "cancelled", "queued"]) {
    const r = decideBridgeAccess({ ...running, status }, NOW);
    assert.equal(!r.ok && r.status, 409, status);
    assert.match(!r.ok ? r.error : "", new RegExp(status));
  }
  const many = decideBridgeAccess({ ...running, calls: BRIDGE_LIMITS.callsPerJob + 1 }, NOW);
  assert.equal(!many.ok && many.status, 429);
  assert.deepEqual(decideBridgeAccess({ ...running, calls: BRIDGE_LIMITS.callsPerJob }, NOW), { ok: true });
});

test("unknown and expired tokens give the same answer, so a caller learns nothing about tokens", () => {
  const a = decideBridgeAccess(null, NOW);
  const b = decideBridgeAccess({ ...running, expiresAt: new Date(NOW.getTime() - 5000) }, NOW);
  assert.deepEqual(a, b);
});

test("a cancel request keeps reads open and closes writes", () => {
  assert.equal(canWrite({ cancelRequested: false }), true);
  assert.equal(canWrite({ cancelRequested: true }), false);
});

test("the tool allowlist is exact; writes are a subset of it", () => {
  for (const t of BRIDGE_TOOLS) assert.equal(isBridgeTool(t), true);
  for (const t of ["", "GET-RUN", "get-run ", "approve", "request-render", "__proto__", "constructor", 7, null, undefined, {}]) assert.equal(isBridgeTool(t), false, String(t));
  for (const w of BRIDGE_WRITE_TOOLS) assert.equal(isBridgeTool(w), true);
  assert.deepEqual([...BRIDGE_TOOLS].sort(), ["blocker", "get-run", "list-artifacts", "progress"]);
});

test("progress arguments follow the PROGRESS.json limits and need a note", () => {
  assert.deepEqual(parseProgressArgs({ step: "2", of: "5", note: "  writing\nthe script " }), { ok: true, value: { step: 2, of: 5, note: "writing the script" } });
  assert.equal(parseProgressArgs({ step: 6, of: 5, note: "x" }).ok, false);
  assert.equal(parseProgressArgs({ step: -1, of: 5, note: "x" }).ok, false);
  assert.equal(parseProgressArgs({ step: 1, of: 51, note: "x" }).ok, false);
  assert.equal(parseProgressArgs({ step: 1.5, of: 5, note: "x" }).ok, false);
  assert.equal(parseProgressArgs({ step: 1, of: 5, note: "  " }).ok, false);
  assert.equal(parseProgressArgs("nope").ok, false);
  const long = parseProgressArgs({ step: 1, of: 2, note: "n".repeat(900) });
  assert.equal(long.ok && long.value.note.length, BRIDGE_LIMITS.noteChars);
});

test("a bridge progress reads like the worker's own PROGRESS.json report", () => {
  const e = progressEvent({ step: 2, of: 4, note: "writing" });
  assert.equal(e.message, "Muse agent: step 2 of 4: writing");
  assert.equal(e.fraction, 0.4);
  assert.equal(progressEvent({ step: 0, of: 4, note: "x" }).fraction, 0.05);
  assert.ok(progressEvent({ step: 4, of: 4, note: "x" }).fraction < 0.8);
});

test("a blocker needs a short lowercase code and a message, and reads back from its event", () => {
  const ok = parseBlockerArgs({ code: "Brief-Unclear", message: "The brief does not say who the video is for." });
  assert.equal(ok.ok, true);
  const v = ok.ok ? ok.value : null;
  assert.equal(v?.code, "brief-unclear");
  assert.equal(parseBlockerArgs({ code: "x", message: "m" }).ok, false);
  assert.equal(parseBlockerArgs({ code: "has space", message: "m" }).ok, false);
  assert.equal(parseBlockerArgs({ code: "ok-code", message: "" }).ok, false);
  const text = blockerEventMessage(v!);
  assert.equal(text, "Blocker [brief-unclear]: The brief does not say who the video is for.");
  assert.deepEqual(parseBlocker(text), v);
  assert.equal(parseBlocker("Claimed by w1 (attempt 1)"), null);
  assert.equal(parseBlocker("Blocker [BAD]: x"), null);
});

test("a blocker stays current until the agent reports a later step; repeats count once", () => {
  const b = (code: string) => ({ message: `Blocker [${code}]: m ${code}` });
  assert.deepEqual(currentBlockers([b("asset-missing"), b("brief-unclear"), b("asset-missing")]).map((x) => x.code), ["brief-unclear", "asset-missing"]);
  assert.deepEqual(currentBlockers([b("asset-missing"), { message: "Muse agent: step 2 of 4: going on" }]), []);
  assert.deepEqual(currentBlockers([{ message: "Claimed" }]), []);
});

test("a facade job lists the files of every attempt of its own task, and no other job does", () => {
  const id = "0F6C1E2A-3B4D-4E5F-8A9B-0C1D2E3F4A5B";
  assert.equal(facadeTaskScope({ museStage: "facade", facadeTaskId: id }), id.toLowerCase());
  assert.equal(facadeTaskScope({ museStage: "idea", facadeTaskId: id }), "");
  assert.equal(facadeTaskScope({ museStage: "facade", facadeTaskId: "x' OR '1'='1" }), "");
  assert.equal(facadeTaskScope({}), "");
});

test("the run is the one the payload names, and a test task has none", () => {
  assert.equal(runScope({ runId: "0F6C1E2A-3B4D-4E5F-8A9B-0C1D2E3F4A5B" }), "0f6c1e2a-3b4d-4e5f-8a9b-0c1d2e3f4a5b");
  assert.equal(runScope({ runId: "test" }), null);
  assert.equal(runScope({ runId: "x' OR '1'='1" }), null);
  assert.equal(runScope({}), null);
  assert.equal(runScope({ runId: 5 }), null);
});

test("artifact lines carry no storage path and flag files that are too big to fetch", () => {
  const line = artifactLine({ id: "a1", name: "agent-result.json", contentType: "application/json", bytes: 100, sha256: "ab", jobId: "j1" });
  assert.deepEqual(line, { id: "a1", name: "agent-result.json", kind: "json", role: "result", bytes: 100, sha256: "ab", fetchable: true });
  const role = (name: string, contentType: string) => artifactLine({ id: "a", name, contentType, bytes: 1, sha256: "x", jobId: "j" }).role;
  assert.equal(role("agent-workspace.json", "application/json"), "workspace");
  assert.equal(role("agent-page.json", "application/json"), "page");
  assert.equal(role("agent-video.mp4", "video/mp4"), "video");
  assert.equal(role("render.mp4", "application/octet-stream"), "video");
  assert.equal(role("agent-still-1.png", "image/png"), "still");
  assert.equal(role("notes.txt", "text/plain"), "file");
  assert.equal(artifactLine({ id: "a2", name: "video.mp4", contentType: "video/mp4", bytes: BRIDGE_LIMITS.artifactBytes + 1, sha256: "cd", jobId: "j1" }).fetchable, false);
  assert.equal(mayFetchArtifact({ bytes: BRIDGE_LIMITS.artifactBytes }).ok, true);
  assert.equal(mayFetchArtifact({ bytes: BRIDGE_LIMITS.artifactBytes + 1 }).ok, false);
});

test("the config summary drops secret-looking keys and names nested objects instead of copying them", () => {
  const s = summarizeConfig({ format: "short", durationSec: 30, apiKey: "sk-123", hermesToken: "t", purposes: ["a", 3, "b"], nested: { x: 1, y: 2 }, note: "n".repeat(900) });
  assert.equal("apiKey" in s, false);
  assert.equal("hermesToken" in s, false);
  assert.deepEqual(s.purposes, ["a", "b"]);
  assert.equal(s.nested, "{x, y}");
  assert.equal((s.note as string).length, 300);
  assert.equal(s.durationSec, 30);
});

const snapInput = () => ({
  job: { id: "j1", stage: "script", museStage: "script" },
  run: { id: "r1", code: "VS-0042", topic: "Why cats purr", state: "running", config: { format: "short", secretKey: "no" }, createdAt: new Date("2026-12-12T09:00:00Z") },
  stages: [
    { stage: "idea", state: "passed", attempt: 1, error: null, output: { summary: "Cats purr to heal" } },
    { stage: "script", state: "running", attempt: 2, error: null, output: {} },
    { stage: "render", state: "failed", attempt: 1, error: "ffmpeg\nfailed", output: {} },
  ],
  reviews: [{ stage: "idea", kind: "idea", state: "approved", note: "good" }],
  gates: [{ gate: "G-script", passed: false, score: 40 }],
  artifacts: [{ id: "a1", name: "x.json", contentType: "application/json", bytes: 5, sha256: "h", jobId: "j1" }],
  events: [
    { level: "info", message: "Claimed", createdAt: new Date("2026-12-12T09:30:00Z") },
    { level: "warn", message: "Blocker [asset-missing]: no logo", createdAt: new Date("2026-12-12T09:40:00Z") },
  ],
});

test("the snapshot has the run, stages with a sentence each, review, QC, artifacts, blockers and events", () => {
  const s = shapeRunSnapshot(snapInput()) as Record<string, any>;
  assert.equal(s.run.code, "VS-0042");
  assert.deepEqual(s.run.config, { format: "short" });
  assert.deepEqual(s.stages.map((x: any) => [x.stage, x.state, x.summary]), [["idea", "passed", "Cats purr to heal"], ["script", "running", ""], ["render", "failed", "ffmpeg failed"]]);
  assert.deepEqual(s.reviews, [{ stage: "idea", kind: "idea", state: "approved", note: "good" }]);
  assert.deepEqual(s.qc, [{ gate: "G-script", passed: false, score: 40 }]);
  assert.equal(s.artifacts[0].id, "a1");
  assert.deepEqual(s.blockers, [{ code: "asset-missing", message: "no logo" }]);
  assert.equal(s.events.length, 2);
  assert.equal(s.task.jobId, "j1");
});

test("a task with no run says so and still returns its own events and blockers", () => {
  const s = shapeRunSnapshot({ ...snapInput(), run: null }) as Record<string, any>;
  assert.equal(s.run, null);
  assert.match(s.note, /does not belong to a run/);
  assert.equal(s.blockers.length, 1);
  assert.equal(s.stages, undefined);
});

test("the snapshot stays small: lists are capped", () => {
  const many = Array.from({ length: 200 }, (_, i) => ({ level: "info", message: `e${i}`, createdAt: new Date() }));
  const s = shapeRunSnapshot({ ...snapInput(), events: many }) as Record<string, any>;
  assert.equal(s.events.length, 15);
  assert.equal(s.events.at(-1).message, "e199");
  assert.ok(JSON.stringify(s).length < 20_000);
});
