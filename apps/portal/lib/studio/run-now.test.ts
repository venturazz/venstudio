import { test } from "node:test";
import assert from "node:assert/strict";
import { currentStageOf, describeNow, openBlockers, parseBlockerEvent, parseProgressEvent, type NowInput, type NowMuse } from "./run-now.ts";

const T = new Date("2026-12-12T10:00:00Z");
const ev = (message: string, level = "info") => ({ level, message, at: T });
const input = (over: Partial<NowInput> = {}): NowInput => ({
  run: { state: "running" },
  stages: [
    { stage: "idea", state: "passed", error: null },
    { stage: "script", state: "running", error: null },
  ],
  openReview: null,
  storyboardReady: false,
  hermesWaitLine: "",
  muse: null,
  ...over,
});
const muse = (over: Partial<NowMuse> = {}): NowMuse => ({ status: "running", workerName: "Nyx", message: "Claimed", events: [], ...over });

test("event parsers read the three shapes and ignore anything else", () => {
  assert.deepEqual(parseBlockerEvent("Blocker [asset-missing]: no logo file"), { code: "asset-missing", message: "no logo file" });
  assert.equal(parseBlockerEvent("Blocker [Bad]: x"), null);
  assert.equal(parseBlockerEvent("Claimed by w1"), null);
  assert.equal(parseProgressEvent("Muse agent: step 2 of 5: writing the script"), "step 2 of 5: writing the script");
  assert.equal(parseProgressEvent("Muse agent: step 2 of 5"), "step 2 of 5");
  assert.equal(parseProgressEvent("TASK.md written"), null);
});

test("a blocker stays until a later step, and counts once per code", () => {
  const e = [ev("Blocker [a-b]: one"), ev("Blocker [c-d]: two"), ev("Blocker [a-b]: one again")];
  assert.deepEqual(openBlockers(e).map((b) => [b.code, b.message]), [["c-d", "two"], ["a-b", "one again"]]);
  assert.deepEqual(openBlockers([...e, ev("Muse agent: step 3 of 5: going on")]), []);
});

test("the current stage is the first one running or pending", () => {
  assert.equal(currentStageOf(input().stages), "script");
  assert.equal(currentStageOf([{ stage: "idea", state: "passed", error: null }]), "idea");
  assert.equal(currentStageOf([]), "");
});

test("a Muse task that is working: who, the latest note, and nothing for the owner to do", () => {
  const v = describeNow(input({ muse: muse({ events: [ev("Claimed by Nyx"), ev("Muse agent: step 2 of 5: writing the script")] }) }));
  assert.equal(v.headline, "Script: Muse is working");
  assert.equal(v.who, "Muse, on Nyx");
  assert.equal(v.progress, "step 2 of 5: writing the script");
  assert.equal(v.tone, "info");
  assert.match(v.next.text, /^Nothing to do\./);
  assert.equal(v.next.href, null);
});

test("a queued Muse task says it waits for a worker", () => {
  const v = describeNow(input({ muse: muse({ status: "queued", workerName: null }) }));
  assert.match(v.headline, /waiting for a Muse worker/);
  assert.equal(v.who, "Muse");
});

test("a blocker turns the view to a warning and says what the owner can do; a quiet task is flagged too", () => {
  const withBlocker = describeNow(input({ muse: muse({ events: [ev("Blocker [brief-unclear]: who is it for?", "warn")] }) }));
  assert.equal(withBlocker.tone, "warn");
  assert.deepEqual(withBlocker.blockers, [{ code: "brief-unclear", message: "who is it for?" }]);
  assert.match(withBlocker.next.text, /Muse flagged a problem/);
  const quiet = describeNow(input({ muse: muse({ events: [ev("Muse agent: step 1 of 5: x"), ev("No progress from the Muse agent for 20 min (no step, no blocker).", "warn")] }) }));
  assert.equal(quiet.tone, "warn");
  assert.equal(quiet.warnings.length, 1);
  // The warning is not shown once the agent said something after it.
  const recovered = describeNow(input({ muse: muse({ events: [ev("No progress from the Muse agent for 20 min", "warn"), ev("Muse agent: step 2 of 5: back")] }) }));
  assert.deepEqual(recovered.warnings, []);
});

test("without any progress event the job's own message is the note, but a bare Claimed is not", () => {
  assert.equal(describeNow(input({ muse: muse({ message: "TASK.md written; waiting" }) })).progress, "TASK.md written; waiting");
  assert.equal(describeNow(input({ muse: muse({ message: "Claimed" }) })).progress, null);
});

test("a waiting review is the owner's turn and links to Review", () => {
  const v = describeNow(input({ run: { state: "waiting-human" }, openReview: { kind: "idea", stage: "idea" } }));
  assert.equal(v.headline, "Waiting for your decision");
  assert.equal(v.next.href, "/review");
  assert.match(v.next.text, /^Your turn: pick an idea\./);
  assert.equal(v.who, null);
  assert.equal(describeNow(input({ storyboardReady: true })).next.href, "/review");
});

test("Hermes busy: who is Hermes and nothing is for the owner to do", () => {
  const v = describeNow(input({ hermesWaitLine: "Hermes is busy; trying again at 10:05" }));
  assert.equal(v.who, "Hermes");
  assert.equal(v.progress, "Hermes is busy; trying again at 10:05");
  assert.match(v.next.text, /^Nothing to do/);
});

test("with no Muse task, a thinking stage is Hermes and a production stage is a worker", () => {
  assert.equal(describeNow(input()).who, "Hermes");
  const render = describeNow(input({ stages: [{ stage: "render", state: "running", error: null }] }));
  assert.equal(render.who, "The studio and a render worker");
  assert.equal(render.headline, "Video: in progress");
});

test("finished, cancelled and failed runs end the story", () => {
  assert.equal(describeNow(input({ run: { state: "done" } })).tone, "ok");
  assert.equal(describeNow(input({ run: { state: "cancelled" } })).headline, "Cancelled");
  const failed = describeNow(input({ run: { state: "failed" }, stages: [{ stage: "voice", state: "failed", error: "No voice worker" }] }));
  assert.equal(failed.tone, "danger");
  assert.equal(failed.headline, "Stopped at voice");
  assert.equal(failed.progress, "No voice worker");
  assert.equal(failed.next.href, null);
  const withReview = describeNow(input({ run: { state: "failed" }, stages: [{ stage: "voice", state: "failed", error: "x" }], openReview: { kind: "stage-error", stage: "voice" } }));
  assert.equal(withReview.next.href, "/review");
});
