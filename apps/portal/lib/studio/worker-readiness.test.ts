import assert from "node:assert/strict";
import { test } from "node:test";
import { READINESS_STALE_MS, parseReadiness, readinessBadge, readinessLine } from "./worker-readiness.ts";

/** A worker that proved everything: the shape the probe actually sends. */
const good = {
  state: "ready",
  at: new Date().toISOString(),
  version: "0.43.0",
  render: {
    browser: "chrome-headless-shell",
    browserPath: "/home/hatch/.cache/venstudio/chromium/chrome-headless-shell",
    webgl: { needed: true, ready: true, reason: null, packs: ["blocky-story"], missing: [] },
    withheld: [],
    proved: ["remotion-2d", "html-capture", "preview-frames", "command"],
  },
  wake: { mechanism: "muse-hook", provedAt: new Date().toISOString(), detail: "the agent's own hook (venstudio-inbox) polls inbox/" },
  refusal: { item: "a job this machine cannot run is refused by name", ok: true, detail: 'refused with "no renderer for engine venstudio-readiness-probe"' },
  reasons: [],
};

test("a report that says ready with the evidence behind it is ready — once the inbox test has completed", () => {
  const badge = readinessBadge({
    readiness: good,
    jobTypes: ["agent-task", "echo"],
    wakeTest: { status: "succeeded", wakeSec: 12.5 },
  });
  assert.equal(badge.state, "ready");
  assert.deepEqual(badge.reasons, []);
  assert.match(readinessLine(badge), /^ready: proved remotion-2d, html-capture/);
  assert.match(readinessLine(badge), /inbox test passed/);
});

test("wake is proved by the portal's inbox test completing, not by a hook being declared or a flag being given", () => {
  const untested = readinessBadge({ readiness: good, jobTypes: ["agent-task", "echo"] });
  assert.equal(untested.state, "degraded");
  assert.match(untested.reasons.join("\n"), /no completed inbox test yet/);

  const running = readinessBadge({
    readiness: good,
    jobTypes: ["agent-task"],
    wakeTest: { status: "running", wakeSec: null },
  });
  assert.equal(running.state, "degraded");
  assert.match(running.reasons.join("\n"), /inbox test the portal sent is running/);

  const failed = readinessBadge({
    readiness: good,
    jobTypes: ["agent-task"],
    wakeTest: { status: "failed", wakeSec: null },
  });
  assert.equal(failed.state, "degraded");
  assert.match(failed.reasons.join("\n"), /inbox test the portal sent is failed/);
});

test("a render-only worker needs no inbox test, because nothing has to wake for a render", () => {
  const renderOnly = readinessBadge({ readiness: good, jobTypes: ["render"] });
  assert.equal(renderOnly.state, "ready");
});

test("a worker that says ready without a browser is not ready, and the page says which side it disbelieves", () => {
  const badge = readinessBadge({ readiness: { ...good, render: { ...good.render, browser: null, browserPath: null } } });
  assert.equal(badge.state, "degraded");
  assert.match(badge.reasons.join("\n"), /says ready but names no browser/);
});

test("no report is provisioning, not a ready worker and not a broken one", () => {
  for (const nothing of [null, undefined, {}, "not json", { state: "yes" }, { state: "ready" }]) {
    const badge = readinessBadge({ readiness: nothing });
    assert.equal(badge.state, "provisioning", `${JSON.stringify(nothing)} must not read as ready`);
    assert.match(readinessLine(badge), /no readiness report yet/);
  }
});

test("a refusal that was never exercised is degraded, because a fallback browser is the silent failure", () => {
  const badge = readinessBadge({ readiness: { ...good, refusal: { ...good.refusal, ok: null, detail: null } } });
  assert.equal(badge.state, "degraded");
  assert.match(badge.reasons.join("\n"), /refusal path was never exercised/);

  const lied = readinessBadge({ readiness: { ...good, refusal: { ...good.refusal, ok: false, detail: "it answered anyway" } } });
  assert.equal(lied.state, "degraded");
  assert.match(lied.reasons.join("\n"), /was not refused: it answered anyway/);
});

test("a machine with nothing that starts its agent is degraded only if it takes agent tasks", () => {
  const noWake = { ...good, wake: { mechanism: "none", provedAt: null, detail: "nothing this worker can see starts the agent" } };
  const takes = readinessBadge({ readiness: noWake, jobTypes: ["agent-task"] });
  assert.equal(takes.state, "degraded");
  assert.match(takes.reasons.join("\n"), /takes agent tasks but has no wake/);
});

test("a report nobody heard from in a day is not evidence of a working machine", () => {
  const old = { ...good, at: new Date(Date.now() - READINESS_STALE_MS - 60_000).toISOString() };
  const badge = readinessBadge({ readiness: old });
  assert.equal(badge.state, "degraded");
  assert.match(badge.reasons.join("\n"), /last report is 26 h old/);
});

test("the worker's own reasons are kept, in its order, ahead of the portal's disagreements", () => {
  const badge = readinessBadge({
    readiness: { ...good, state: "degraded", reasons: ["the renderer is installed but its probe fails: exit 1", "packs withheld: voxel-build"] },
  });
  assert.equal(badge.state, "degraded");
  assert.equal(badge.reasons[0], "the renderer is installed but its probe fails: exit 1");
  assert.equal(badge.reasons[1], "packs withheld: voxel-build");
  assert.match(readinessLine(badge), /^degraded: the renderer is installed/);
  assert.match(readinessLine(badge), /\(\+1 more\)/);
});

test("a report is read as stored: a jsonb string and an object are the same report", () => {
  assert.deepEqual(parseReadiness(JSON.stringify(good)), parseReadiness(good));
  const parsed = parseReadiness(good);
  assert.equal(parsed?.render.proved.length, 4);
  assert.equal(parsed?.refusal.ok, true);
  // Unknown mechanisms and junk entries are cut rather than trusted.
  const trimmed = parseReadiness({ ...good, wake: { mechanism: "telepathy", provedAt: 7, detail: 9 }, render: { ...good.render, withheld: [null, { capability: "x" }, { reason: "no capability" }] } });
  assert.equal(trimmed?.wake.mechanism, "none");
  assert.equal(trimmed?.wake.provedAt, null);
  assert.deepEqual(trimmed?.render.withheld, [{ capability: "x", reason: "" }, { capability: "unknown", reason: "no capability" }]);
});

test("the badge never invents detail the worker did not send", () => {
  const badge = readinessBadge({ readiness: { ...good, render: { ...good.render, browser: "chrome", wake: undefined } } });
  assert.equal(badge.browser, "chrome");
  assert.equal(badge.withheld.length, 0);
});
test("a test answered by another worker proves nothing about this one", () => {
  const badge = readinessBadge({
    readiness: good,
    jobTypes: ["agent-task"],
    wakeTest: { status: "succeeded", wakeSec: 40, byTarget: false },
  });
  assert.equal(badge.state, "degraded", "another worker's success is not this worker's proof");
  assert.match(badge.reasons.join("\n"), /answered by another worker, not this one/);

  const unprefixed = readinessBadge({
    readiness: good,
    jobTypes: ["agent-task"],
    wakeTest: { status: "succeeded", wakeSec: 40 },
  });
  assert.equal(unprefixed.state, "ready", "an older row with no claimant fact is judged on its status alone");
});
