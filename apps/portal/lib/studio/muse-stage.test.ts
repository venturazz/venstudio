import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MUSE_QUEUE_GIVE_UP_MIN,
  museStageJson,
  executorsText,
  isMuseThinkStage,
  messagesText,
  museStageAnswer,
  museStagePayload,
  museStagePayloadIssues,
  parsePageBundle,
  MUSE_PAGE_TIMEOUT_SEC,
  museOverflowApplies,
  museRenderPayload,
  museRenderRefusals,
  MUSE_RENDER_TIMEOUT_SEC,
  museStagePoll,
  museProducePayload,
  museStageRefusals,
  museThinkingExecutors,
  parseStageExecutors,
  renderExecutor,
  renderRoute,
  runsOnMuse,
} from "./muse-stage.ts";
import { buildRunConfig, parseRunConfig, runSettings } from "./run-config.ts";
import { MUSE_RESULT_SCHEMA, type MuseWorkerFacts } from "./muse-task.ts";

const NOW = new Date("2026-11-23T12:00:00Z");
const ago = (min: number) => new Date(NOW.getTime() - min * 60_000);
const WORKER: MuseWorkerFacts = { id: "w1", name: "muse-1", status: "active", jobTypes: ["render-video", "agent-task"], version: "0.16.0", lastSeenAt: ago(5) };

test("executors: only known thinking stages set to muse are kept; nothing stored means Hermes", () => {
  assert.deepEqual(parseStageExecutors(undefined), {});
  assert.deepEqual(parseStageExecutors("muse"), {});
  assert.deepEqual(parseStageExecutors([]), {});
  assert.deepEqual(parseStageExecutors({ idea: "muse", script: "hermes", storyboard: "muse", voice: "muse", qc: "muse" }), { idea: "muse", storyboard: "muse" });
  assert.deepEqual(parseStageExecutors(museThinkingExecutors()), { idea: "muse", research: "muse", script: "muse", storyboard: "muse", "scene-spec": "muse", "skill-brief": "muse", "html-design": "muse", render: "muse" });
  assert.equal(runsOnMuse({ idea: "muse" }, "idea"), true);
  assert.equal(runsOnMuse({ idea: "muse" }, "script"), false);
  assert.equal(runsOnMuse(undefined, "idea"), false);
  assert.equal(runsOnMuse({ idea: "muse" }, "storyboard"), false);
  assert.equal(runsOnMuse({ render: "muse" }, "render"), true);
  assert.equal(runsOnMuse({ render: "muse" }, "qc"), false);
  assert.equal(runsOnMuse({ storyboard: "muse" }, "storyboard"), true);
  assert.equal(isMuseThinkStage("storyboard"), true);
  assert.equal(isMuseThinkStage("voice"), false);
  assert.equal(executorsText(undefined), null);
  assert.equal(executorsText({}), null);
  assert.equal(executorsText(museThinkingExecutors()), "Muse does the idea, research, script, storyboard, scene-spec, skill-brief, html-design, render");
});

test("run config: Muse thinking is stored on the run and read back; a run without it reads as before", () => {
  const req = { format: "short" as const, language: "en", themeId: "", purposes: [], subtitles: [], brief: "x" };
  const plain = buildRunConfig(req, { category: null }, { styleId: "s" });
  if (!plain.ok) throw new Error(plain.error);
  assert.equal(plain.config.executors, undefined);
  const muse = buildRunConfig({ ...req, thinkOnMuse: true }, { category: null }, { styleId: "s" });
  if (!muse.ok) throw new Error(muse.error);
  assert.deepEqual(muse.config.executors, { idea: "muse", research: "muse", script: "muse", storyboard: "muse", "scene-spec": "muse", "skill-brief": "muse", "html-design": "muse", render: "muse" });
  const back = parseRunConfig(JSON.parse(JSON.stringify(muse.config)));
  assert.deepEqual(back.executors, muse.config.executors);
  assert.equal(parseRunConfig({}).executors, undefined);
  assert.ok(runSettings(back).some((r) => r.label === "Muse" && /Muse does the idea/.test(r.value)));
  assert.ok(!runSettings(parseRunConfig({})).some((r) => r.label === "Muse"));
});

test("the task for a stage: the Hermes ask as PROMPT.md, the schema as SPEC.json, result.json as the one output", () => {
  const prompt = messagesText([
    { role: "system", content: "You are the director." },
    { role: "user", content: "Give 5 ideas.\n" },
  ]);
  assert.match(prompt, /## system\n\nYou are the director\./);
  assert.match(prompt, /## user\n\nGive 5 ideas\./);
  const p = museStagePayload({ stage: "idea", prompt, runId: "r1", project: "A topic" });
  assert.equal(p.mode, "hold");
  assert.equal(p.museStage, "idea");
  assert.equal(p.runId, "r1");
  assert.deepEqual(p.outputs, ["result.json"]);
  assert.equal(p.workOrderId, undefined);
  assert.ok((p.prompt as string).length <= 1500);
  assert.match(p.prompt as string, /PROMPT\.md/);
  assert.match(p.prompt as string, /FAILED\.json/);
  const files = p.context as Array<{ name: string; text: string }>;
  assert.deepEqual(files.map((f) => f.name), ["PROMPT.md", "SPEC.json"]);
  const spec = JSON.parse(files[1].text) as Record<string, unknown>;
  assert.equal(spec.kind, "result");
  assert.equal(spec.stage, "idea");
  assert.equal(spec.schema, MUSE_RESULT_SCHEMA.idea);
  assert.deepEqual(museStagePayloadIssues(p), []);
});

test("a very long ask is cut to fit the context limit instead of being refused", () => {
  const p = museStagePayload({ stage: "research", prompt: "x".repeat(400_000), runId: "r", project: "p" });
  assert.deepEqual(museStagePayloadIssues(p), []);
  const text = (p.context as Array<{ text: string }>)[0].text;
  assert.match(text, /\[cut: longer than this file may be\]/);
});

test("refusals: each reason is the thing to change", () => {
  assert.deepEqual(museStageRefusals({ portalFlag: true, workers: [WORKER], now: NOW }), []);
  assert.deepEqual(museStageRefusals({ portalFlag: false, workers: [WORKER], now: NOW }), ["Set MUSE_AGENT_TASKS=1 on the portal"]);
  assert.match(museStageRefusals({ portalFlag: true, workers: [], now: NOW })[0], /No Muse worker reports agent-task/);
  assert.match(museStageRefusals({ portalFlag: true, workers: [{ ...WORKER, jobTypes: ["render-video"] }], now: NOW })[0], /No Muse worker reports agent-task/);
  assert.match(museStageRefusals({ portalFlag: true, workers: [{ ...WORKER, status: "draining" }], now: NOW })[0], /No Muse worker reports agent-task/);
  // 0.15.0 takes thinking tasks but cannot return a rendered video; every Muse stage needs 0.16.0.
  assert.match(museStageRefusals({ portalFlag: true, workers: [{ ...WORKER, version: "0.15.0" }], now: NOW })[0], /Update the Muse worker to 0\.16\.0/);
  assert.match(museStageRefusals({ portalFlag: true, workers: [{ ...WORKER, version: null }], now: NOW })[0], /Update the Muse worker/);
  assert.match(museStageRefusals({ portalFlag: true, workers: [{ ...WORKER, lastSeenAt: ago(300) }], now: NOW })[0], /last 75 min/);
  // One current worker is enough, even when another is old or gone.
  assert.deepEqual(museStageRefusals({ portalFlag: true, workers: [{ ...WORKER, id: "old", version: "0.13.0", lastSeenAt: ago(900) }, WORKER], now: NOW }), []);
  assert.deepEqual(museStageRefusals({ portalFlag: false, workers: [], now: NOW }).length, 2);
});

test("the answer is read with the stage's own validator, and a bad one says what is wrong", () => {
  const ideas = JSON.stringify({ ideas: Array.from({ length: 5 }, (_, i) => ({ title: `T${i}`, hook: "h", angle: "a", score: 70 + i })) });
  const ok = museStageAnswer("idea", ideas);
  assert.ok(ok.ok);
  assert.equal(museStageAnswer("idea", null).ok, false);
  const bad = museStageAnswer("idea", '{"ideas":[]}');
  assert.equal(bad.ok, false);
  assert.match(bad.ok ? "" : bad.error, /idea answer was not usable/);
  const notJson = museStageAnswer("script", "here is your script");
  assert.match(notJson.ok ? "" : notJson.error, /not valid JSON/);
});

test("a waiting stage: working, queued, finished, failed with the agent's reason, or given up on", () => {
  const job = (status: string, extra: Partial<{ error: string | null; createdAt: Date }> = {}) => ({ status, error: null, createdAt: ago(5), ...extra });
  assert.deepEqual(museStagePoll(job("succeeded"), NOW), { kind: "read" });
  assert.deepEqual(museStagePoll(job("running"), NOW), { kind: "wait", text: "Muse is working on this step" });
  assert.deepEqual(museStagePoll(job("queued"), NOW), { kind: "wait", text: "Waiting for a Muse worker to take this step" });
  assert.deepEqual(museStagePoll(job("failed", { error: "The Muse agent could not finish: the image tool is down" }), NOW), {
    kind: "error",
    error: "The Muse agent's task failed: The Muse agent could not finish: the image tool is down",
  });
  assert.deepEqual(museStagePoll(job("failed"), NOW), { kind: "error", error: "The Muse agent's task failed" });
  assert.match((museStagePoll(job("cancelled"), NOW) as { error: string }).error, /cancelled/);
  assert.match((museStagePoll(null, NOW) as { error: string }).error, /no longer exists/);
  const stale = museStagePoll(job("queued", { createdAt: ago(MUSE_QUEUE_GIVE_UP_MIN + 1) }), NOW);
  assert.match((stale as { error: string }).error, /No Muse worker took this step within 90 min/);
  // A running task is never given up on here: the worker's own 40 min limit ends it.
  assert.equal(museStagePoll(job("running", { createdAt: ago(600) }), NOW).kind, "wait");
});

test("overflow: only a thinking stage that Hermes holds, and only when switched on", () => {
  const on = { overflowOn: true, executors: undefined };
  for (const stage of ["idea", "research", "script", "storyboard", "scene-spec", "skill-brief", "html-design"]) assert.equal(museOverflowApplies({ ...on, stage }), true, stage);
  for (const stage of ["preview", "assets", "voice", "render", "qc"]) assert.equal(museOverflowApplies({ ...on, stage }), false, stage);
  assert.equal(museOverflowApplies({ stage: "idea", executors: undefined, overflowOn: false }), false);
  // A stage the run already gave to Muse is not "overflow".
  assert.equal(museOverflowApplies({ stage: "idea", executors: { idea: "muse" }, overflowOn: true }), false);
  assert.equal(museOverflowApplies({ stage: "script", executors: { idea: "muse" }, overflowOn: true }), true);
});

test("a storyboard answer is read with the storyboard validator; an unknown provider is dropped, not refused", () => {
  const board = (provider?: string) =>
    JSON.stringify({ shots: [{ beatRole: "hook", seconds: 4, description: "A door opens", imagePrompt: "An open wooden door in warm light", ...(provider ? { provider } : {}) }] });
  const ok = museStageAnswer("storyboard", board());
  assert.ok(ok.ok);
  assert.equal(museStageAnswer("storyboard", '{"shots":[]}').ok, false);
  assert.match((museStageAnswer("storyboard", '{"nope":1}') as { error: string }).error, /storyboard answer was not usable/);
  const p = museStagePayload({ stage: "storyboard", prompt: "x", runId: "r", project: "p" });
  const spec = JSON.parse((p.context as Array<{ text: string }>)[1].text) as { schema: string; stage: string };
  assert.equal(spec.stage, "storyboard");
  assert.match(spec.schema, /"shots"/);
});

test("the parsed answer goes to the caller's own validator: a skill brief is not judged by the default text-brief rules", () => {
  assert.deepEqual(museStageJson('{"shots":[]}'), { ok: true, value: { shots: [] } });
  assert.match((museStageJson("not json") as { error: string }).error, /not valid JSON/);
  assert.match((museStageJson(null) as { error: string }).error, /no result\.json came back/);
  const p = museStagePayload({ stage: "skill-brief", prompt: "x", runId: "r", project: "p" });
  assert.equal((JSON.parse((p.context as Array<{ text: string }>)[1].text) as { stage: string }).stage, "skill-brief");
  assert.equal(isMuseThinkStage("skill-brief"), true);
  // A page is a thinking stage now: the agent writes it into out/ as files, and the same validator checks it.
  assert.equal(isMuseThinkStage("html-design"), true);
});

test("the render task: skill, brief, contract and spec as files, the narration as an input, video.mp4 as the one output", () => {
  const p = museRenderPayload({
    runId: "r1",
    skillRef: { id: "stick-figure", version: "1.0.0", status: "candidate" },
    project: "Rice",
    width: 1080,
    height: 1920,
    fps: 30,
    durationSec: 41.6,
    narration: { assetId: "aaaaaaaa-1111-4111-8111-000000000001", ext: "wav", seconds: 41.62 },
    captions: ["Rice feeds half the world."],
    script: "Rice feeds half the world.",
    skill: { name: "/stick-figure", aliases: [], mode: "project", input: "Record the voiceover with tts_kokoro.py.", output: "A finished reel." },
    brief: { format: "text", shots: [{ beat: "hook", seconds: 3 }], text: "Project brief." },
    contract: { pacing: { maxShotSeconds: 4 } },
    ownerNote: "Bigger captions",
  });
  assert.equal(p.mode, "hold");
  assert.equal(p.stage, "render");
  assert.equal(p.museRender, true);
  assert.deepEqual(p.skill, { id: "stick-figure", version: "1.0.0", status: "candidate" });
  assert.deepEqual(p.outputs, ["video.mp4"]);
  assert.deepEqual(p.inputs, ["aaaaaaaa-1111-4111-8111-000000000001"]);
  assert.deepEqual(p.inputFiles, [{ assetId: "aaaaaaaa-1111-4111-8111-000000000001", name: "narration.wav" }]);
  assert.equal(p.timeoutSec, MUSE_RENDER_TIMEOUT_SEC);
  assert.ok((p.prompt as string).length <= 1500);
  const files = Object.fromEntries((p.context as Array<{ name: string; text: string }>).map((f) => [f.name, f.text]));
  assert.deepEqual(Object.keys(files), ["SKILL.md", "BRIEF.md", "CONTRACT.md", "SPEC.json"]);
  assert.match(files["SKILL.md"], /# Skill: \/stick-figure/);
  assert.match(files["SKILL.md"], /skip any voiceover or TTS step/);
  assert.match(files["BRIEF.md"], /Project brief\./);
  assert.match(files["BRIEF.md"], /Bigger captions/);
  assert.match(files["CONTRACT.md"], /maxShotSeconds/);
  const spec = JSON.parse(files["SPEC.json"]) as { files: Array<{ name: string; width: number; durationSec: number }>; narration: { file: string } };
  assert.deepEqual([spec.files[0].name, spec.files[0].width, spec.files[0].durationSec], ["video.mp4", 1080, 42]);
  assert.equal(spec.narration.file, "in/narration.wav");
  assert.deepEqual(museStagePayloadIssues(p), []);
});

test("a Muse render goes only to a worker that installed exactly the pack's skill", () => {
  const skill = { id: "stick-figure", version: "1.0.0" };
  const w = { ...WORKER, version: "0.17.0", capabilities: ["ffmpeg", "skill:stick-figure@1.0.0"] };
  assert.deepEqual(museRenderRefusals({ skill, packId: "stick-figure", workers: [w], now: NOW }), []);
  assert.match(museRenderRefusals({ skill: null, packId: "hermes-x", workers: [w], now: NOW })[0], /names no skill in venstudio-styles/);
  assert.match(museRenderRefusals({ skill, packId: "p", workers: [{ ...w, version: "0.16.0" }], now: NOW })[0], /Update the Muse worker to 0\.17\.0/);
  assert.match(museRenderRefusals({ skill, packId: "p", workers: [{ ...w, capabilities: ["skill:stick-figure@0.9.0"] }], now: NOW })[0], /has \/stick-figure@1\.0\.0 installed yet/);
  assert.match(museRenderRefusals({ skill, packId: "p", workers: [{ ...w, jobTypes: [] }], now: NOW })[0], /reports agent-task/);
  assert.match(museRenderRefusals({ skill, packId: "p", workers: [{ ...w, lastSeenAt: ago(200) }], now: NOW })[0], /last 75 min/);
});

test("render choice: worker first, the portal only when the owner says so", () => {
  // "hermes" is a render-only choice and it survives a round trip; the other stages still drop it.
  assert.deepEqual(parseStageExecutors({ render: "hermes" }), { render: "hermes" });
  assert.deepEqual(parseStageExecutors({ render: "hermes", idea: "muse" }), { idea: "muse", render: "hermes" });
  assert.deepEqual(parseStageExecutors({ idea: "hermes" }), {});
  assert.equal(renderExecutor(undefined), null);
  assert.equal(renderExecutor({}), null);
  assert.equal(renderExecutor({ idea: "muse" }), null);
  assert.equal(renderExecutor({ render: "muse" }), "muse");
  assert.equal(renderExecutor({ render: "hermes" }), "hermes");
  assert.equal(executorsText({ render: "hermes" }), "The portal renders (research only)");
  assert.equal(executorsText({ idea: "muse", render: "hermes" }), "Muse does the idea (except the render: the portal draws it, research only)");
});

test("render route: no choice and a ready Muse worker renders on the worker, not in the portal", () => {
  const ready = { skill: true, refusals: [] as string[] };
  // The default: a run that never ticked "Muse does the work" still renders on a worker when one is ready.
  assert.deepEqual(renderRoute(undefined, ready), { route: "muse" });
  assert.deepEqual(renderRoute({}, ready), { route: "muse" });
  assert.deepEqual(renderRoute({ idea: "muse" }, ready), { route: "muse" });
  // The owner said Muse explicitly: the stage does not second-guess it.
  assert.deepEqual(renderRoute({ render: "muse" }, null), { route: "muse" });
  // The owner kept the portal: no note, no fallback.
  assert.deepEqual(renderRoute({ render: "hermes" }, ready), { route: "portal" });
  // Nothing can take it: the portal renders and the stage carries the reason, in words.
  const blocked = renderRoute(undefined, { skill: false, refusals: ["Set MUSE_AGENT_TASKS=1 on the portal"] });
  assert.equal(blocked.route, "portal");
  assert.match(blocked.note ?? "", /research only, never published/);
  assert.match(blocked.note ?? "", /Set MUSE_AGENT_TASKS=1 on the portal/);
  // A skill with a reason is refused too: both halves must be fine.
  const half = renderRoute(undefined, { skill: true, refusals: ["Update this worker to 0.16.0 or later"] });
  assert.equal(half.route, "portal");
  assert.match(half.note ?? "", /0\.16\.0/);
});

test("a page task asks for the page as files, and tells the agent to look before it answers", () => {
  const payload = museStagePayload({ stage: "html-design", prompt: "## system\n\nwrite a page", runId: "run-1", project: "Naga" });
  assert.deepEqual(payload.outputs, ["result.json", "index.html"]);
  assert.equal(payload.timeoutSec, MUSE_PAGE_TIMEOUT_SEC);
  const spec = JSON.parse((payload.context as { name: string; text: string }[]).find((c) => c.name === "SPEC.json")!.text);
  assert.deepEqual(spec.files.map((f: { name: string }) => f.name), ["result.json", "index.html"]);
  assert.match(String(payload.prompt), /render one frame of it, look at that frame, fix what is wrong/);
  // A thinking step keeps the one-file ask.
  const think = museStagePayload({ stage: "script", prompt: "## system\n\nx", runId: "run-1", project: "Naga" });
  assert.deepEqual(think.outputs, ["result.json"]);
  assert.ok(!/render one frame/.test(String(think.prompt)));
});

test("a page that came back as files is read with index.html first", () => {
  const bundle = JSON.stringify({ format: 1, kind: "venstudio-html-page", files: { "lib.js": "1", "index.html": "<html>", "a.css": "x" } });
  assert.deepEqual(parsePageBundle(bundle)?.map((f) => f.path), ["index.html", "a.css", "lib.js"]);
  assert.equal(parsePageBundle(null), null);
  assert.equal(parsePageBundle("not json"), null);
  assert.equal(parsePageBundle(JSON.stringify({ kind: "other", files: {} })), null);
});

test("a run may hand the page to Muse", () => {
  assert.deepEqual(parseStageExecutors({ "html-design": "muse" }), { "html-design": "muse" });
});

test("a produce payload carries DIRECTION.md and tells Muse to treat it as options, only when given", () => {
  const measure = { width: 1080, height: 1920, fps: 30, durationSec: 30 } as never;
  const o = { brief: "# Brief", prompt: "p", runId: "r", project: "x", measure };
  const plain = museProducePayload(o);
  assert.deepEqual((plain.context as { name: string }[]).map((c) => c.name), ["BRIEF.md", "PROMPT.md"]);
  assert.doesNotMatch(String(plain.prompt), /DIRECTION\.md/);
  const withDir = museProducePayload({ ...o, notes: "n", direction: "  Angle A or B  " });
  const ctx = withDir.context as { name: string; text: string }[];
  assert.deepEqual(ctx.map((c) => c.name), ["BRIEF.md", "DIRECTION.md", "PROMPT.md", "NOTES.md"]);
  assert.match(ctx[1].text, /Angle A or B/);
  assert.match(String(withDir.prompt), /options, not a recipe/);
  assert.match(String(withDir.prompt), /`note`/);
  assert.deepEqual(museStagePayloadIssues(withDir), []);
  assert.equal(museProducePayload({ ...o, direction: "   " }).prompt, plain.prompt);
});

test("a produce payload keeps its workspace, and a revision restores the last one (run workspace, worker 0.25.0)", () => {
  const measure = { width: 1080, height: 1920, fps: 30, durationSec: 30 } as never;
  const o = { brief: "# Brief", prompt: "p", runId: "r", project: "x", measure };
  const first = museProducePayload(o);
  assert.deepEqual(first.workspace, { upload: true });
  assert.deepEqual(first.inputs, []);
  assert.equal("inputFiles" in first, false);
  const ws = { artifactId: "aaaaaaaa-1111-4111-8111-000000000001", sha256: "a".repeat(64), attempt: 1, jobId: "bbbbbbbb-1111-4111-8111-000000000001" };
  const revision = museProducePayload({ ...o, workspace: ws });
  assert.deepEqual(revision.inputs, [ws.artifactId]);
  assert.deepEqual(revision.inputFiles, [{ assetId: ws.artifactId, name: "workspace.json" }]);
  assert.deepEqual(revision.workspace, { upload: true, restore: { artifactId: ws.artifactId, sha256: ws.sha256, attempt: 1, fromJobId: ws.jobId } });
  assert.deepEqual(museStagePayloadIssues(revision), []);
  // Only the produce task keeps a workspace: nothing restores an html-design page or a thinking step, so they upload none.
  assert.equal("workspace" in museStagePayload({ stage: "html-design", prompt: "x", runId: "r", project: "p" }), false);
  assert.equal("workspace" in museStagePayload({ stage: "script", prompt: "x", runId: "r", project: "p" }), false);
});
