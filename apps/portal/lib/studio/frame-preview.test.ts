import { test } from "node:test";
import assert from "node:assert/strict";
import { emptyStills, parsePreviewResult } from "./frame-preview.ts";

test("a still that is one colour is a shot that drew nothing", () => {
  // The numbers are the voxel page's own: a shot built from parts reads 39–49% flat, the same page with the story taken
  // out of it reads 92–95%. Both cases carry 27–33 colours, so flatness is the whole signal.
  const stills = [
    { name: "still-01.jpg", atSec: 0, flat: 41.2, colours: 268 },
    { name: "still-02.jpg", atSec: 4, flat: 95.4, colours: 29 },
    { name: "still-03.jpg", atSec: 8, flat: 92.7, colours: 26 },
    { name: "still-04.jpg", atSec: 12, flat: 62.4, colours: 51 },
  ];
  assert.deepEqual(emptyStills(stills).map((e) => [e.index, e.flat]), [[2, 95.4], [3, 92.7]]);
});

test("a still the worker could not measure is not called empty", () => {
  // A worker older than 0.19.3, or a page whose canvas could not be read, sends no reading. Silence is not a verdict: the
  // preview goes on and the look is judged on the video.
  assert.deepEqual(emptyStills([{ name: "still-01.jpg", atSec: 0 }]), []);
  // A reading without colours still counts: flatness is the signal, colours were never the gate.
  assert.deepEqual(emptyStills([{ name: "still-01.jpg", atSec: 0, flat: 97 }]).map((e) => e.flat), [97]);
});

test("a scene with a subject keeps its flatness well under the line", () => {
  // The line is drawn where the page's own two cases leave room: nothing measured sat between 49% and 92%.
  assert.deepEqual(emptyStills([{ name: "still-01.jpg", atSec: 0, flat: 49.9, colours: 33 }]), []);
  assert.deepEqual(emptyStills([{ name: "still-01.jpg", atSec: 0, flat: 89.9, colours: 30 }]), []);
  assert.equal(emptyStills([{ name: "still-01.jpg", atSec: 0, flat: 90, colours: 30 }]).length, 1);
});

test("the worker's reading survives parsing, and nonsense does not", () => {
  const r = parsePreviewResult({
    stills: [
      { name: "still-01.jpg", atSec: 0, bytes: 90_000, flat: 97.5, colours: 2 },
      { name: "still-02.jpg", atSec: 4, bytes: 90_000, flat: 400, colours: -3 },
      { name: "still-03.jpg", atSec: 8, bytes: 90_000 },
    ],
  });
  assert.deepEqual(
    r.stills.map((s) => [s.flat, s.colours]),
    [
      [97.5, 2],
      [100, 0],
      [undefined, undefined],
    ],
  );
});