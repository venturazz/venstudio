import assert from "node:assert/strict";
import { test } from "node:test";
import type { PacksIndex } from "./venstudio-worker.ts";
import { wantedWebglPacks } from "./venstudio-worker.ts";

/**
 * `wantedWebglPacks` is the intent half of the WebGL2 verdict: the style-index packs that draw with WebGL2 and that this
 * worker version is meant to have. `webglStatus` compares it with what is installed, so a machine named a pack it never
 * installed reports the gap instead of `needed: false` — the report that used to leave the portal with nothing to explain
 * and `provisionRenderer` with no gap to watch for.
 */

const entry = (id: string, over: Partial<PacksIndex["packs"][number]> = {}) => ({
  id,
  version: "0.1.2",
  status: "",
  engine: "html-capture",
  minWorkerVersion: "0.10.0",
  composition: null,
  sha256: "0".repeat(64),
  environment: null,
  ...over,
});

const index = (packs: ReturnType<typeof entry>[]) => ({ format: 1, commit: null, packs }) as unknown as PacksIndex;

test("wantedWebglPacks: the WebGL2 packs the index names for this version", () => {
  const i = index([
    entry("blocky-story"),
    entry("voxel-build", { version: "0.5.4" }),
    entry("mood-lines"), // html-capture, but it draws without WebGL2
    entry("paper-craft", { engine: "remotion-2d" }),
  ]);
  assert.deepEqual(wantedWebglPacks(i), ["blocky-story", "voxel-build"]);
});

test("wantedWebglPacks: a pack this worker is too old for is not wanted here", () => {
  const i = index([entry("blocky-story", { minWorkerVersion: "0.99.0" })]);
  assert.deepEqual(wantedWebglPacks(i), []);
  assert.deepEqual(wantedWebglPacks(i, "1.0.0"), ["blocky-story"]);
  // The default version is this worker's own, which is what the report is written against.
  assert.deepEqual(wantedWebglPacks(index([entry("blocky-story")])), ["blocky-story"]);
});

test("wantedWebglPacks: no index, nothing wanted", () => {
  assert.deepEqual(wantedWebglPacks(null), []);
});
