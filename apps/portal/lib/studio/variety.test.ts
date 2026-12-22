/**
 * Variety gate (variety.ts): an identical page scores high, a different one low, and the thresholds sit between.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { VARIETY_K, VARIETY_TOO_SIMILAR, VARIETY_WARN, VARIETY_WEIGHTS, doNotRepeatMarkdown, footprintOf, jaccard, ngrams, paletteOf, readVariety, structureSignature, varietyIssue, varietyReport, type Footprint } from "./variety.ts";
import type { ProduceResult } from "./produce.ts";

const make = (o: { title?: string; colours?: string[]; scenes?: Array<[string, number]>; script?: string; skills?: string[] }): ProduceResult =>
  ({
    idea: { title: o.title ?? "T", angle: "a", why: "w" },
    script: o.script ?? "the quick brown fox jumps over the lazy dog near the old river bank today",
    design: {
      files: [{ path: "index.html", text: `<style>${(o.colours ?? ["#ff3300", "#0044cc"]).map((c, i) => `.c${i}{color:${c}}`).join("")} body{background:#fff;color:#000}</style>` }],
      note: "",
      scenes: (o.scenes ?? [["hook", 3], ["body", 5], ["payoff", 4]]).map(([beat, seconds]) => ({ beat, seconds, caption: "c" })),
    },
    note: "",
    sources: [],
    skillsUsed: (o.skills ?? ["alpha", "beta"]).map((id) => ({ id, how: "" })),
    memory: "",
    concepts: [],
    chosen: { concept: "", why: "" },
    deviations: [],
    critique: [],
  }) as unknown as ProduceResult;

test("weights add up to 1 and the thresholds are ordered", () => {
  assert.ok(Math.abs(Object.values(VARIETY_WEIGHTS).reduce((a, b) => a + b, 0) - 1) < 1e-9);
  assert.ok(0 < VARIETY_WARN && VARIETY_WARN < VARIETY_TOO_SIMILAR && VARIETY_TOO_SIMILAR < 1);
});

test("palette: hex colours bucketed, short forms expanded, greys ignored, near colours equal", () => {
  assert.deepEqual(paletteOf(["a{color:#F30}b{color:#ff3300}c{color:#000;d:#fff;e:#888}"]), paletteOf(["#ff3300"]));
  assert.equal(paletteOf(["#000000 #ffffff #808080"]).length, 0);
  assert.deepEqual(paletteOf(["#ff3300"]), paletteOf(["#fe3301"]), "a one-digit tweak is the same colour");
  assert.notDeepEqual(paletteOf(["#ff3300"]), paletteOf(["#0044cc"]));
});

test("jaccard and n-grams", () => {
  assert.equal(jaccard([1, 2], [2, 3]), 1 / 3);
  assert.equal(jaccard([], []), 0);
  assert.deepEqual([...ngrams("One two, three FOUR")], ["one two three", "two three four"]);
  assert.equal(ngrams("two words").size, 0);
});

test("an identical video scores 1 and is too similar; the issue names the run and what to change", () => {
  const a = footprintOf(make({}));
  const past: Footprint = { ...footprintOf(make({ title: "Earlier" }), "R-7") };
  const r = varietyReport(a, [past]);
  assert.equal(r.score, 1);
  assert.equal(r.level, "too-similar");
  assert.equal(r.closest?.code, "R-7");
  const issue = varietyIssue(r) ?? "";
  assert.match(issue, /R-7, "Earlier"/);
  assert.match(issue, /use a different set of colours/);
  assert.match(issue, /change the number, length and order of the scenes/);
});

test("different palette, structure, words and skills score low", () => {
  const now = footprintOf(
    make({ colours: ["#22aa44", "#aa22aa"], scenes: [["setup", 1], ["body", 1.5], ["body", 6], ["cta", 2], ["outro", 1]], script: "completely different narration about gardens and slow tea in the early morning light", skills: ["gamma"] }),
  );
  const r = varietyReport(now, [footprintOf(make({}), "R-1")]);
  assert.ok(r.score < VARIETY_WARN, String(r.score));
  assert.equal(r.level, "ok");
  assert.equal(varietyIssue(r), null);
});

test("between the thresholds only warns: same colours and skills, but another structure and other words", () => {
  const now = footprintOf(make({ scenes: [["cta", 1], ["outro", 1], ["setup", 6], ["setup", 6], ["hook", 1]], script: "completely different narration about gardens and slow tea in the early morning light" }));
  const r = varietyReport(now, [footprintOf(make({}), "R-2")]);
  assert.ok(r.score >= VARIETY_WARN && r.score < VARIETY_TOO_SIMILAR, String(r.score));
  assert.equal(r.level, "warn");
  assert.equal(varietyIssue(r), null, "a warning is not an issue");
  // The same structure and words under new colours and skills is still the same video.
  const reskinned = varietyReport(footprintOf(make({ colours: ["#22aa44", "#aa22aa"], skills: ["gamma"] })), [footprintOf(make({}), "R-2")]);
  assert.equal(reskinned.level, "too-similar");
});

test("only the last K videos count and the closest one is reported; no history means nothing to compare", () => {
  const now = footprintOf(make({}));
  const far = footprintOf(make({ colours: ["#22aa44"], scenes: [["body", 9]], script: "x y z w v u", skills: ["q"] }), "FAR");
  const near = footprintOf(make({}), "NEAR");
  assert.equal(varietyReport(now, [far, near]).closest?.code, "NEAR");
  assert.equal(varietyReport(now, [...Array(VARIETY_K).fill(far), near]).closest?.code, "FAR", "the sixth is not compared");
  const none = varietyReport(now, []);
  assert.equal(none.checked, 0);
  assert.equal(none.level, "ok");
});

test("do-not-repeat summary lists the last K with colours, structure and skills; empty for none", () => {
  assert.equal(doNotRepeatMarkdown([]), "");
  const md = doNotRepeatMarkdown([footprintOf(make({ title: "Bridges" }), "R-3")]);
  assert.match(md, /R-3: "Bridges"\. Colours/);
  assert.match(md, /Structure: 3 scenes: hookm bodyl payoffl/);
  assert.match(md, /Skills: alpha, beta/);
  assert.match(structureSignature({ durations: ["s"], beats: ["hook"] }), /1 scenes: hooks/);
});

test("readVariety reads a stored report and ignores junk", () => {
  const r = varietyReport(footprintOf(make({})), [footprintOf(make({}), "R-1")]);
  assert.deepEqual(readVariety({ variety: JSON.parse(JSON.stringify(r)) })?.level, "too-similar");
  assert.equal(readVariety({ variety: { level: "bad" } }), null);
  assert.equal(readVariety({}), null);
});
