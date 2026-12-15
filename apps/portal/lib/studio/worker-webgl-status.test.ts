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
