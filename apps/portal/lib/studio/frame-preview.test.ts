import { test } from "node:test";
import assert from "node:assert/strict";
import { emptyStills, parsePreviewResult } from "./frame-preview.ts";

test("a still that is one colour is a shot that drew nothing", () => {
  const stills = [
    { name: "still-01.jpg", atSec: 0, flat: 41.2, colours: 268 },
    { name: "still-02.jpg", atSec: 4, flat: 98.6, colours: 2 },
    { name: "still-03.jpg", atSec: 8, flat: 96.1, colours: 3 },
    { name: "still-04.jpg", atSec: 12, flat: 62.4, colours: 51 },
  ];
  assert.deepEqual(emptyStills(stills).map((e) => [e.index, e.flat, e.colours]), [[2, 98.6, 2], [3, 96.1, 3]]);
});

test("a still the worker could not measure is not called empty", () => {
  // Older workers send no reading. Silence is not a verdict: the preview goes on and the look is judged on the video.
  assert.deepEqual(emptyStills([{ name: "still-01.jpg", atSec: 0 }]), []);
  assert.deepEqual(emptyStills([{ name: "still-01.jpg", atSec: 0, flat: 97 }]), []);
});

test("a flat frame with many colours is a picture, and passes", () => {
  // Paper and ink: 96% white, but antialiasing means hundreds of colours. Flatness alone would refuse a correct still.
  assert.deepEqual(emptyStills([{ name: "still-01.jpg", atSec: 0, flat: 96.4, colours: 212 }]), []);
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