import { test } from "node:test";
import assert from "node:assert/strict";
import { parseWorkerWebglStatus, webglGapNote } from "./worker-webgl-status.ts";

test("a well-formed report parses, and so does the JSON-string-in-jsonb shape an early claim leaves", () => {
  const report = { needed: true, ready: false, reason: "WebGL2 context unavailable", packs: ["blocky-story"] };
  assert.deepEqual(parseWorkerWebglStatus(report), report);
  assert.deepEqual(parseWorkerWebglStatus(JSON.stringify(report)), report);
});

test("a malformed report reads as not reported rather than being coerced", () => {
  // No required boolean: coalescing to false would invent an answer the worker never gave.
  assert.equal(parseWorkerWebglStatus({ ready: true, reason: null, packs: [] }), null);
  assert.equal(parseWorkerWebglStatus({ needed: true, reason: null, packs: [] }), null);
  // A reason that is neither a string nor null, and packs that are not strings.
  assert.equal(parseWorkerWebglStatus({ needed: true, ready: false, reason: 7, packs: [] }), null);
  assert.equal(parseWorkerWebglStatus({ needed: true, ready: false, reason: null, packs: [1] }), null);
  assert.equal(parseWorkerWebglStatus("not json"), null);
  assert.equal(parseWorkerWebglStatus(null), null);
});

test("the gap note is silent when nothing is withheld, and names the cause and the repair when it is", () => {
  // Not reported (an older worker), not needed, or the probe passed: nothing to explain.
  assert.equal(webglGapNote(null), "");
  assert.equal(webglGapNote({ needed: false, ready: true, reason: null, packs: [] }), "");
  assert.equal(webglGapNote({ needed: true, ready: true, reason: null, packs: ["blocky-story"] }), "");

  const note = webglGapNote({ needed: true, ready: false, reason: "WebGL2 context unavailable", packs: ["blocky-story"] });
  assert.match(note, /WebGL2 is unavailable on this machine/);
  assert.match(note, /pack:blocky-story is withheld/);
  assert.match(note, /WebGL2 context unavailable/);
  // The repair, and the one command whose output settles it.
  assert.match(note, /install\.sh --system-deps-only/);
  assert.match(note, /run\.sh selftest/);
});

test("more than one withheld pack is listed with plural wording", () => {
  const note = webglGapNote({ needed: true, ready: false, reason: "no Chromium for WebGL2", packs: ["blocky-story", "voxel-build"] });
  assert.match(note, /pack:blocky-story, pack:voxel-build are withheld/);
});

test("a browser that draws black gets the browser repair, not the library one", () => {
  // The two faults need different actions: reinstalling the same Chrome for Testing build or adding libraries would
  // change nothing, so advice that sends the operator there is worse than no advice.
  const black = webglGapNote({
    needed: true,
    ready: false,
    reason: "the WebGL2 context works but the browser drew black (0,0,0) instead of the clear colour",
    packs: ["voxel-build"],
  });
  assert.match(black, /VENSTUDIO_CHROMIUM_PATH/);
  assert.doesNotMatch(black, /--system-deps-only/);

  const noContext = webglGapNote({ needed: true, ready: false, reason: "WebGL2 context unavailable", packs: ["voxel-build"] });
  assert.match(noContext, /--system-deps-only/);
  assert.doesNotMatch(noContext, /VENSTUDIO_CHROMIUM_PATH/);
  // No root is needed for those libraries any more, so the unprivileged re-install is named before the sudo form: an
  // operator who reaches for the privileged command first is doing a step the machine could have done itself.
  assert.match(noContext, /re-running the install needs no root/);
  assert.ok(
    noContext.indexOf("needs no root") < noContext.indexOf("sudo bash install.sh --system-deps-only"),
    "the no-root route has to come first",
  );
});

test("parseWorkerWebglStatus: keeps the missing packs, and their absence stays absent", () => {
  assert.deepEqual(parseWorkerWebglStatus({ needed: true, ready: true, reason: null, packs: [], missing: ["blocky-story"] }), {
    needed: true,
    ready: true,
    reason: null,
    packs: [],
    missing: ["blocky-story"],
  });
  // A worker before 0.40.0 sends no field: it must not come back as "nothing is missing".
  assert.deepEqual(parseWorkerWebglStatus({ needed: true, ready: true, reason: null, packs: [] }), {
    needed: true,
    ready: true,
    reason: null,
    packs: [],
  });
  assert.deepEqual(
    parseWorkerWebglStatus({ needed: true, ready: true, reason: null, packs: [], missing: [1, "blocky-story", "voxel-build"] })?.missing,
    ["blocky-story", "voxel-build"],
  );
});

test("webglGapNote: a pack the index names but the machine never installed is an install, not a library", () => {
  const note = webglGapNote({ needed: true, ready: true, reason: null, packs: [], missing: ["blocky-story"] });
  assert.match(note, /pack:blocky-story is named by the style index but not installed/);
  assert.match(note, /no root needed/);
  assert.match(note, /run\.sh selftest/);
  assert.doesNotMatch(note, /--system-deps-only/, "the libraries are not the fault here");

  const two = webglGapNote({ needed: true, ready: true, reason: null, packs: [], missing: ["blocky-story", "voxel-build"] });
  assert.match(two, /pack:blocky-story, pack:voxel-build are named by the style index/);

  // Both faults at once: the withheld story still leads, and the missing pack is named after it.
  const both = webglGapNote({
    needed: true,
    ready: false,
    reason: "WebGL2 context unavailable",
    packs: ["voxel-build"],
    missing: ["blocky-story"],
  });
  assert.match(both, /WebGL2 is unavailable on this machine/);
  assert.match(both, /also named by the style index and not installed here/);
});
