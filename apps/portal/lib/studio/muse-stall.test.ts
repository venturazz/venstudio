import { test } from "node:test";
import assert from "node:assert/strict";
import { STALL_EVENT_PREFIX, STALL_MINUTES, decideStall, stallThresholdMin } from "./muse-stall.ts";

const at = (min: number) => new Date(Date.UTC(2026, 11, 12, 10, 0, 0) + min * 60_000);

test("the threshold follows the kind of task and is generous for long ones", () => {
  assert.equal(stallThresholdMin({ stage: "script", museStage: "script" }), 15);
  assert.equal(stallThresholdMin({}), 15);
  assert.equal(stallThresholdMin({ stage: "facade", museStage: "facade", facadeTaskId: "x" }), 15);
  assert.equal(stallThresholdMin({ stage: "html-design", museStage: "html-design" }), 30);
  assert.equal(stallThresholdMin({ stage: "html-design", produce: true }), 60);
  assert.equal(stallThresholdMin({ stage: "render", museRender: true }), 90);
  assert.ok(STALL_MINUTES.render > STALL_MINUTES.produce && STALL_MINUTES.produce > STALL_MINUTES.page && STALL_MINUTES.page > STALL_MINUTES.default);
});

test("an override replaces every threshold, and a bad one is ignored", () => {
  assert.equal(stallThresholdMin({ stage: "render" }, 7), 7);
  assert.equal(stallThresholdMin({ stage: "render" }, 0), 90);
  assert.equal(stallThresholdMin({ stage: "render" }, null), 90);
  assert.equal(stallThresholdMin({ stage: "render" }, Number.NaN), 90);
});

test("no warning before the threshold, a warning at it", () => {
  const base = { lastActivityAt: at(0), lastWarnedAt: null, thresholdMin: 15 };
  assert.deepEqual(decideStall({ ...base, now: at(14) }), { warn: false });
  const d = decideStall({ ...base, now: at(15) });
  assert.equal(d.warn, true);
  assert.equal(d.warn && d.quietMin, 15);
  assert.ok(d.warn && d.message.startsWith(STALL_EVENT_PREFIX));
});

test("one warning per quiet spell; new activity re-arms it", () => {
  const warned = { lastActivityAt: at(0), lastWarnedAt: at(16), thresholdMin: 15 };
  assert.equal(decideStall({ ...warned, now: at(60) }).warn, false);
  // A step arrived at 20 min, then silence again.
  const again = { lastActivityAt: at(20), lastWarnedAt: at(16), thresholdMin: 15 };
  assert.equal(decideStall({ ...again, now: at(34) }).warn, false);
  assert.equal(decideStall({ ...again, now: at(35) }).warn, true);
});

test("a task with no known activity is never warned about", () => {
  assert.equal(decideStall({ lastActivityAt: null, lastWarnedAt: null, now: at(500), thresholdMin: 15 }).warn, false);
});
