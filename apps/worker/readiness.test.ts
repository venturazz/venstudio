import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { readinessReport, readinessSummary } from "./venstudio-worker.ts";

/**
 * Readiness (0.44.0), from the machine's side. A bare machine is the interesting case: it has nothing, and the report
 * still has to be honest about that — including the one probe that proves a job it cannot run is refused by name rather
 * than quietly handed to a browser fallback.
 */
const homes: string[] = [];
function home() {
  const h = mkdtempSync(path.join(tmpdir(), "vs-readiness-"));
  homes.push(h);
  return h;
}

test("a machine with nothing says so, and still refuses an engine it does not have by name", async () => {
  const h = home();
  const r = await readinessReport(h, "tick");
  assert.equal(r.state, "degraded", "a bare machine is not ready");
  assert.equal(r.version.length > 0, true);
  assert.equal(Number.isNaN(Date.parse(r.at)), false);
  assert.deepEqual(Object.keys(r), ["state", "at", "version", "render", "wake", "refusal", "reasons"], "the wire shape the portal parses");
  assert.equal(r.render.browser, null);
  assert.equal(r.render.browserPath, null);
  // This box may have ffmpeg (so `command` is proved); what it cannot have is a renderer nobody installed or a browser
  // nobody pinned, and those are listed as withheld with the probe's own reason.
  assert.ok(r.render.proved.every((c) => ["remotion-2d", "html-capture", "preview-frames", "command"].includes(c)));
  assert.deepEqual(
    r.render.withheld.map((w) => w.capability).sort(),
    ["html-capture", "remotion-2d"],
    "the renderers are withheld, and each says why",
  );
  for (const w of r.render.withheld) assert.ok(w.reason.length > 0, `${w.capability} needs a reason from its probe`);
  if (r.render.proved.length === 0) assert.match(r.reasons.join("\n"), /no renderer passed its probe/);
  // The refusal is the answer to the worst silent failure in the installer review: it must be a named refusal, not a
  // fallback that succeeded, so this passes on a machine with no renderer at all.
  assert.equal(r.refusal.ok, true);
  assert.match(r.refusal.detail ?? "", /venstudio-readiness-probe/);
  assert.match(r.reasons.join("\n"), /no Chromium to draw with/);
  assert.match(r.wake.mechanism, /^(none|command|muse-hook)$/);
});

test("the summary an owner reads ends with the reason it is degraded, not with a green light", async () => {
  const h = home();
  const text = readinessSummary(await readinessReport(h, "tick"));
  assert.match(text, /^worker 0\.44\.0: degraded/m);
  assert.match(text, /browser: none/);
  assert.match(text, /refusal: ok — refused with/);
  assert.match(text, /degraded: /);
});

test("a worker that takes agent tasks without a wake is called out, because that is five timed-out jobs", async () => {
  const h = home();
  const before = process.env.VENSTUDIO_AGENT_TASKS;
  process.env.VENSTUDIO_AGENT_TASKS = "1";
  try {
    const r = await readinessReport(h, "hold");
    assert.match(r.reasons.join("\n"), /advertises agent-task but nothing starts its agent/);
  } finally {
    if (before === undefined) delete process.env.VENSTUDIO_AGENT_TASKS;
    else process.env.VENSTUDIO_AGENT_TASKS = before;
  }
});

process.on("exit", () => {
  for (const h of homes) rmSync(h, { recursive: true, force: true });
});