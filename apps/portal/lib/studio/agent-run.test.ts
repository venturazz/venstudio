import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AGENT_RUN_KIND,
  AGENT_RUN_MAX_RESULT_BYTES,
  AGENT_RUN_STAGES,
  SKILL_CONTEXT_FILE,
  agentRunBrief,
  agentRunContext,
  agentRunIssues,
  agentRunPayload,
  agentRunPlan,
  agentRunValidators,
  parseAgentRunResult,
  skillContextFile,
} from "./agent-run.ts";
import { MUSE_CONTEXT_LIMITS, MUSE_RESULT_MAX_BYTES } from "./muse-task.ts";

// MIN_IDEAS is 5, so the fixture is a valid answer rather than one that proves nothing.
const ideas = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ title: `Title ${i + 1}`, hook: `Hook ${i + 1}`, angle: `Angle ${i + 1}`, score: 50 + i }));
const IDEA = { ideas: ideas(5) };

test("agentRunPlan follows the recipe and never adds a stage the run does not have", () => {
  assert.deepEqual(agentRunPlan("image-sequence"), { stages: ["idea", "research", "script", "storyboard"], pictureStage: "storyboard" });
  assert.deepEqual(agentRunPlan("scene-spec"), { stages: ["idea", "research", "script", "scene-spec"], pictureStage: "scene-spec" });
  // clip-sequence is reserved and not built, but its storyboard is a stage its recipe does have, so the arc keeps it.
  assert.deepEqual(agentRunPlan("clip-sequence"), { stages: ["idea", "research", "script", "storyboard"], pictureStage: "storyboard" });
  // hermes-skill and html-design picture stages (skill-brief, html-design) are a later slice: the arc keeps the
  // common prefix and names no picture stage, rather than asking for one nothing here validates.
  assert.deepEqual(agentRunPlan("hermes-skill"), { stages: ["idea", "research", "script"], pictureStage: null });
  assert.deepEqual(agentRunPlan("html-design"), { stages: ["idea", "research", "script"], pictureStage: null });
  assert.deepEqual(agentRunPlan("engine-project"), { stages: ["idea", "research", "script"], pictureStage: null });
  // Every stage of every arc is one of the stages the module knows how to validate.
  for (const recipe of ["image-sequence", "scene-spec", "clip-sequence", "hermes-skill", "html-design", "engine-project"] as const) {
    for (const s of agentRunPlan(recipe).stages) assert.ok((AGENT_RUN_STAGES as readonly string[]).includes(s), `${recipe}: ${s}`);
  }
});

test("the skill travels as its own text, not as a name", () => {
  const skill = { id: "stick-figure", version: "0.2.0", status: "trial", markdown: "# Stick figure\n\nDrawn with a single 8 px line.\n" };
  const file = skillContextFile(skill);
  if (!file) throw new Error("expected a file");
  assert.equal(file.name, SKILL_CONTEXT_FILE);
  assert.match(file.text, /^# Stick figure/);
  assert.match(file.text, /stick-figure 0.2.0/);
  assert.equal(skillContextFile({ ...skill, markdown: "" }), null, "a skill with no text contributes nothing");
});

test("skillContextFile clips on a byte budget rather than sending a 5-name label", () => {
  const big = "x".repeat(200 * 1024);
  const file = skillContextFile({ id: "big", version: "1.0.0", status: "trial", markdown: big });
  if (!file) throw new Error("expected a file");
  const bytes = Buffer.byteLength(file.text, "utf8");
  assert.ok(bytes < 50 * 1024, `clipped to ${bytes} bytes`);
  assert.match(file.text, /truncated/);
});

test("agentRunContext keeps the run's own material inside the worker's context limits", () => {
  const stages = agentRunPlan("image-sequence").stages;
  const prompts = Object.fromEntries(stages.map((s) => [s, `VENSTUDIO_STAGE: ${s}\nwrite the ${s} artifact`]));
  const files = agentRunContext({ stages, prompts, skill: { id: "x", version: "1.0.0", status: "trial", markdown: "# X\n" } });
  assert.deepEqual(files.map((f) => f.name), ["IDEA.md", "RESEARCH.md", "SCRIPT.md", "STORYBOARD.md", SKILL_CONTEXT_FILE]);
  assert.deepEqual(agentRunIssues({ stages, context: files, prompt: "do the arc" }), []);
  assert.ok(files.length <= MUSE_CONTEXT_LIMITS.files);
});

test("agentRunContext refuses to exceed the context budget instead of silently dropping a stage", () => {
  const stages = agentRunPlan("image-sequence").stages;
  const prompts = Object.fromEntries(stages.map((s) => [s, "y".repeat(80 * 1024)]));
  const files = agentRunContext({ stages, prompts });
  assert.ok(files.length === 4);
  const issues = agentRunIssues({ stages, context: files, prompt: "do the arc" });
  assert.ok(issues.some((i) => /context holds .* bytes; at most/.test(i)), issues.join("; "));
});

test("the payload asks for one result.json and names the whole arc", () => {
  const p = agentRunPayload({
    prompt: "do the arc",
    context: [{ name: "IDEA.md", text: "x" }],
    stages: agentRunPlan("scene-spec").stages,
    runId: "00000000-0000-4000-8000-000000000001",
    project: "A lost ship",
  });
  assert.deepEqual(p.outputs, ["result.json"]);
  assert.equal(p.mode, "hold");
  assert.equal(p.kind, AGENT_RUN_KIND);
  assert.deepEqual(p.stages, ["idea", "research", "script", "scene-spec"]);
});

test("the brief says the arc runs in order and answers in one envelope", () => {
  const brief = agentRunBrief({ stages: agentRunPlan("image-sequence").stages, project: "A lost ship", skillId: "stick-figure" });
  assert.match(brief, /idea, then research, then script, then storyboard/);
  assert.match(brief, /out\/result\.json/);
  assert.match(brief, new RegExp(SKILL_CONTEXT_FILE));
  assert.match(brief, new RegExp(String(MUSE_RESULT_MAX_BYTES / 1024)));
});

test("parseAgentRunResult validates each stage with its own validator, in order", () => {
  const stages = agentRunPlan("image-sequence").stages;
  const envelope = JSON.stringify({
    kind: AGENT_RUN_KIND,
    format: 1,
    stages: [
      { stage: "idea", result: IDEA },
      { stage: "research", result: { notes: [{ claim: "c", sourceUrl: "", sourced: false, summary: "s" }] } },
      { stage: "script", result: { hooks: ["a", "b", "c"], chosenHook: 0, script: "One. Two." } },
      { stage: "storyboard", result: { shots: [{ beatRole: "hook", seconds: 3, description: "d", imagePrompt: "p" }] } },
    ],
  });
  const out = parseAgentRunResult(envelope, { stages, validate: agentRunValidators() });
  assert.equal(out.ok, true);
  if (!out.ok) return;
  assert.deepEqual(Object.keys(out.values), ["idea", "research", "script", "storyboard"]);
  assert.deepEqual(out.values.idea, IDEA);
});

test("a bad stage is named, and the stages before it are kept so only it is retried", () => {
  const stages = agentRunPlan("image-sequence").stages;
  const envelope = JSON.stringify({
    kind: AGENT_RUN_KIND,
    format: 1,
    stages: [
      { stage: "idea", result: IDEA },
      { stage: "research", result: { notes: [] } },
      { stage: "script", result: { hooks: ["a", "b", "c"], chosenHook: 0, script: "One." } },
    ],
  });
  const out = parseAgentRunResult(envelope, { stages, validate: agentRunValidators() });
  assert.equal(out.ok, false);
  if (out.ok) return;
  assert.equal(out.stage, "research");
  assert.deepEqual(out.done, ["idea"]);
  assert.ok(out.issues.length > 0);
});

test("a stage the agent skipped is named as the failure, with the prefix kept", () => {
  const stages = agentRunPlan("image-sequence").stages;
  const envelope = JSON.stringify({
    kind: AGENT_RUN_KIND,
    format: 1,
    stages: [
      { stage: "idea", result: IDEA },
      { stage: "script", result: { hooks: ["a", "b", "c"], chosenHook: 0, script: "One." } },
    ],
  });
  const out = parseAgentRunResult(envelope, { stages, validate: agentRunValidators() });
  assert.equal(out.ok, false);
  if (out.ok) return;
  assert.equal(out.stage, "research");
  assert.deepEqual(out.done, ["idea"]);
  assert.match(out.issues[0], /no artifact for "research"/);
});

test("a stage out of order is refused where the order breaks", () => {
  const stages = agentRunPlan("image-sequence").stages;
  const envelope = JSON.stringify({
    kind: AGENT_RUN_KIND,
    format: 1,
    stages: [
      { stage: "script", result: { hooks: ["a", "b", "c"], chosenHook: 0, script: "One." } },
      { stage: "idea", result: IDEA },
    ],
  });
  const out = parseAgentRunResult(envelope, { stages, validate: agentRunValidators() });
  assert.equal(out.ok, false);
  if (out.ok) return;
  assert.equal(out.stage, "idea");
  assert.match(out.issues.join("; "), /out of order/);
});

test("an envelope that is not JSON, or is the wrong kind, is a failure at the first stage", () => {
  const stages = agentRunPlan("scene-spec").stages;
  const notJson = parseAgentRunResult("pictures are nice", { stages, validate: agentRunValidators() });
  assert.equal(notJson.ok, false);
  if (!notJson.ok) assert.equal(notJson.stage, "idea");
  const wrongKind = parseAgentRunResult(JSON.stringify({ kind: "something-else", stages: [] }), { stages, validate: agentRunValidators() });
  assert.equal(wrongKind.ok, false);
  if (!wrongKind.ok) assert.match(wrongKind.issues.join("; "), /venstudio-agent-run/);
});

test("a stage with no validator is a refusal, never a silent pass", () => {
  const stages = agentRunPlan("scene-spec").stages;
  const envelope = JSON.stringify({
    kind: AGENT_RUN_KIND,
    format: 1,
    stages: [
      { stage: "idea", result: IDEA },
      { stage: "research", result: { notes: [{ claim: "The harbour is quiet", sourceUrl: "", sourced: false, summary: "A summary." }] } },
      { stage: "script", result: { hooks: ["a", "b", "c"], chosenHook: 0, script: "The sea took it in one night." } },
      { stage: "scene-spec", result: { scenes: [] } },
    ],
  });
  const out = parseAgentRunResult(envelope, { stages, validate: agentRunValidators() });
  assert.equal(out.ok, false);
  if (out.ok) return;
  // Everything before scene-spec is valid; scene-spec is where the refusal lands, because this map has no
  // validator for it and a merged answer must never be accepted on the agent's word.
  assert.equal(out.stage, "scene-spec");
  assert.deepEqual(out.done, ["idea", "research", "script"]);
  assert.match(out.issues.join("; "), /no validator/);
});

test("the envelope budget is the worker's own result.json limit", () => {
  assert.equal(AGENT_RUN_MAX_RESULT_BYTES, MUSE_RESULT_MAX_BYTES);
});
