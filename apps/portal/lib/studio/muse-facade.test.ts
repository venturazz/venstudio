import { test } from "node:test";
import assert from "node:assert/strict";
import {
  askToTask,
  buildFacadeContext,
  canonicalRequest,
  contextRefText,
  decideTaskIdempotency,
  deriveFacadeStatus,
  FACADE_EVENT_KINDS,
  FACADE_STATES,
  facadePayload,
  facadeTimeoutSec,
  formatTaskCode,
  isFacadePayload,
  MAX_FACADE_WAIT_SECONDS,
  MUSE_FACADE_WORKER_VERSION,
  museFacadeRefusals,
  museReasonFacadeWorker,
  nextContextVersion,
  normalizeFacadeResult,
  parseContextRef,
  parseQuestions,
  parseTaskCode,
  proposeToTask,
  requestHash,
  reviewRunToTask,
  SCHOOL_DATA_ISSUE,
  schoolDataIssues,
  SETTLED_STATES,
  shapeCapabilities,
  stableJson,
  taskView,
  TERMINAL_STATES,
  transitionEvents,
  validateAskArgs,
  validateCancelArgs,
  validateCreateTaskArgs,
  validateListArgs,
  validateProposeArgs,
  validateReplyArgs,
  validateReviewRunArgs,
  validateTaskRefArgs,
  validateWaitArgs,
  answerDecisions,
  appendThreadSummary,
  asFacadeState,
  asFacadeType,
  cancelOutcome,
  decideReplyIdempotency,
  FACADE_EVENT_PREFIXES,
  FACADE_JOB_PRIORITY,
  facadeCloneRefusal,
  facadeRunScope,
  facadeTaskTier,
  likePrefix,
  TASK_WRITTEN_PREFIX,
  mergeDecisions,
  readDecisions,
  readTaskRequest,
  replyDecision,
  replyHash,
  waitForFacade,
  createArgsToTask,
  type FacadeContextInput,
  type FacadeJobFacts,
  type FacadeState,
  type FacadeWorkerFacts,
} from "./muse-facade.ts";
import { contextIssues, MUSE_CONTEXT_LIMITS, MUSE_TIMEOUT_SEC } from "./muse-task.ts";
import { MUSE_RENDER_TIMEOUT_SEC } from "./muse-stage.ts";
import { isMuseThinkStage } from "./muse-stage.ts";
import { blockerEventMessage, progressEvent, runScope } from "./muse-bridge.ts";
import { can } from "./agent-keys.ts";

const RUN = "223e4567-e89b-42d3-a456-426614174001";
const TASK = "323e4567-e89b-42d3-a456-426614174002";
const NOW = new Date("2026-12-09T10:00:00Z");
const GOOD = { request_id: "req-1", type: "research", objective: "Why do suspension bridges hum in the wind?" };

const issuesOf = (r: { ok: boolean; issues?: string[] }) => (r.ok ? [] : (r as { issues: string[] }).issues);

// --- codes and refs

test("task codes format and parse like run codes", () => {
  assert.equal(formatTaskCode(42), "MU-0042");
  assert.equal(formatTaskCode(12345), "MU-12345");
  assert.equal(parseTaskCode(" mu-42 "), "MU-0042");
  assert.equal(parseTaskCode("MU0007"), "MU-0007");
  assert.equal(parseTaskCode("VS-0042"), null);
  assert.equal(parseTaskCode("MU-0"), null);
  assert.throws(() => formatTaskCode(0));
});

test("context references: run, task, artifact and notes", () => {
  assert.deepEqual(parseContextRef("run:vs-42"), { ok: true, value: { kind: "run", runCode: "VS-0042" } });
  assert.deepEqual(parseContextRef(`run:${RUN.toUpperCase()}`), { ok: true, value: { kind: "run", runId: RUN } });
  assert.deepEqual(parseContextRef("task:mu-3"), { ok: true, value: { kind: "task", taskCode: "MU-0003" } });
  assert.deepEqual(parseContextRef(`artifact:${RUN}`), { ok: true, value: { kind: "artifact", artifactId: RUN } });
  assert.deepEqual(parseContextRef("  the second hook felt slow  "), { ok: true, value: { kind: "note", text: "the second hook felt slow" } });
  assert.equal(parseContextRef("run:nope").ok, false);
  assert.equal(parseContextRef("task:VS-1").ok, false);
  assert.equal(parseContextRef("artifact:x").ok, false);
  assert.equal(parseContextRef("x".repeat(501)).ok, false);
  const r = parseContextRef("run:VS-0042");
  assert.ok(r.ok && contextRefText(r.value) === "run:VS-0042");
});

// --- create task: defaults and every 422

test("create task: a minimal request gets safe defaults", () => {
  const r = validateCreateTaskArgs({ ...GOOD, run_id: "vs-7", context_refs: ["run:VS-0007", "note about tone"] }, NOW);
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.equal(r.value.requestId, "req-1");
  assert.equal(r.value.type, "research");
  assert.deepEqual(r.value.run, { runCode: "VS-0007" });
  assert.deepEqual(r.value.permissions, { readRun: true, writeArtifacts: false, requestRender: false, externalActions: false });
  assert.equal(r.value.agent, "any");
  assert.equal(r.value.priority, "normal");
  assert.deepEqual(r.value.constraints, []);
  assert.equal(r.value.contextRefs.length, 2);
  assert.ok(validateCreateTaskArgs({ ...GOOD, type: "general", agent: "muse-1", priority: "high", deadline_at: "2026-12-10T00:00:00Z", thread_id: TASK }, NOW).ok);
});

test("create task: every refusal is a 422 issue", () => {
  const has = (args: Record<string, unknown>, word: RegExp) => {
    const issues = issuesOf(validateCreateTaskArgs(args, NOW));
    assert.ok(issues.some((i) => word.test(i)), `${JSON.stringify(args).slice(0, 80)} -> ${issues.join("|")}`);
  };
  has({ ...GOOD, extra: 1 }, /extra is not an argument/);
  has({ type: "research", objective: "x" }, /request_id is required/);
  has({ ...GOOD, request_id: "has space" }, /request_id/);
  has({ ...GOOD, type: "production" }, /produce_video/);
  has({ ...GOOD, type: "code" }, /type code is not available/);
  has({ ...GOOD, type: "repair" }, /muse_repair_job/);
  has({ ...GOOD, type: "poem" }, /type must be one of research, review, proposal, general/);
  has({ ...GOOD, objective: "" }, /objective is required/);
  has({ ...GOOD, objective: "x".repeat(4001) }, /objective is longer than 4000/);
  has({ ...GOOD, constraints: Array.from({ length: 21 }, () => "c") }, /constraints has 21 items; at most 20/);
  has({ ...GOOD, deliverables: ["x".repeat(501)] }, /deliverables is longer than 500/);
  has({ ...GOOD, acceptance_criteria: "one" }, /acceptance_criteria must be a list/);
  has({ ...GOOD, context_refs: Array.from({ length: 21 }, () => "n") }, /context_refs has 21/);
  has({ ...GOOD, permissions: { request_render: true } }, /request_render must be false/);
  has({ ...GOOD, permissions: { external_actions: true } }, /external_actions must be false/);
  has({ ...GOOD, permissions: { read_run: "yes" } }, /read_run must be true or false/);
  has({ ...GOOD, permissions: { publish: true } }, /permissions\.publish is not an argument/);
  has({ ...GOOD, run_id: "run five" }, /run_id must be a run id/);
  has({ ...GOOD, thread_id: "t1" }, /thread_id must be an id/);
  has({ ...GOOD, agent: "x".repeat(81) }, /agent must be/);
  has({ ...GOOD, capabilities: ["has space"] }, /capabilities must be short ids/);
  has({ ...GOOD, priority: "urgent" }, /priority must be low, normal or high/);
  has({ ...GOOD, deadline_at: "tomorrow" }, /deadline_at must be an ISO date/);
  has({ ...GOOD, deadline_at: "2026-12-01T00:00:00Z" }, /deadline_at must be in the future/);
});

test("the school-data guard refuses belajar.id in the objective and in any list item", () => {
  assert.deepEqual(issuesOf(validateCreateTaskArgs({ ...GOOD, objective: "Check the class list of siswa@belajar.id" }, NOW)), [SCHOOL_DATA_ISSUE]);
  assert.deepEqual(issuesOf(validateCreateTaskArgs({ ...GOOD, constraints: ["fine", "use guru.x@Belajar.ID accounts"] }, NOW)), [SCHOOL_DATA_ISSUE]);
  assert.deepEqual(issuesOf(validateCreateTaskArgs({ ...GOOD, context_refs: ["from akun belajar"] }, NOW)), [SCHOOL_DATA_ISSUE]);
  assert.deepEqual(issuesOf(validateAskArgs({ request_id: "a", question: "Mail budi@smpn1.sch.id" })), [SCHOOL_DATA_ISSUE]);
  assert.deepEqual(issuesOf(validateReplyArgs({ task_id: "MU-1", request_id: "a", message: "ok", answers: [{ answer: "NISN: 0012345678" }] })), [SCHOOL_DATA_ISSUE]);
  assert.deepEqual(schoolDataIssues(["belajar.id", "belajar.id"]), [SCHOOL_DATA_ISSUE]);
  assert.deepEqual(schoolDataIssues(["learning about bridges", null, undefined]), []);
});

// --- the other validators

test("ask, propose and review run: request_id, wait_s cut to 120, and their tasks", () => {
  const a = validateAskArgs({ request_id: "a1", question: " What is a good hook? ", wait_s: 9999, run_id: RUN });
  assert.ok(a.ok);
  if (a.ok) {
    assert.equal(a.value.waitSeconds, MAX_FACADE_WAIT_SECONDS);
    assert.equal(a.value.type, "general");
    assert.equal(a.value.question, "What is a good hook?");
    const t = askToTask(a.value);
    assert.equal(t.type, "general");
    assert.equal(t.objective, "What is a good hook?");
    assert.deepEqual(t.run, { runId: RUN });
  }
  assert.ok(issuesOf(validateAskArgs({ question: "x" })).some((i) => /request_id/.test(i)));
  assert.ok(issuesOf(validateAskArgs({ request_id: "a", question: "x", type: "research" })).some((i) => /general or review/.test(i)));
  assert.ok(issuesOf(validateAskArgs({ request_id: "a", question: "x", type: "production" })).some((i) => /produce_video/.test(i)));
  assert.ok(issuesOf(validateAskArgs({ request_id: "a", question: "x", wait_s: -1 })).some((i) => /wait_s/.test(i)));
  const p = validateProposeArgs({ request_id: "p1", objective: "Three angles for a bridge video", constraints: ["under 60 s"], wait_s: 30 });
  assert.ok(p.ok && p.value.waitSeconds === 30 && proposeToTask(p.value).type === "proposal");
  assert.ok(!validateProposeArgs({ request_id: "p1" }).ok);
  const r = validateReviewRunArgs({ request_id: "r1", run_id: "VS-0042", focus: "pacing" });
  assert.ok(r.ok);
  if (r.ok) {
    const t = reviewRunToTask(r.value);
    assert.equal(t.type, "review");
    assert.match(t.objective, /VS-0042.*pacing/);
    assert.deepEqual(t.run, { runCode: "VS-0042" });
  }
  assert.ok(issuesOf(validateReviewRunArgs({ request_id: "r1" })).some((i) => /run_id is required/.test(i)));
});

test("task refs, wait, reply, cancel and list", () => {
  assert.deepEqual(validateTaskRefArgs({ task_id: "mu-5" }), { ok: true, value: { taskCode: "MU-0005" } });
  assert.deepEqual(validateTaskRefArgs({ task_id: TASK.toUpperCase() }), { ok: true, value: { taskId: TASK } });
  assert.ok(!validateTaskRefArgs({}).ok);
  assert.ok(!validateTaskRefArgs({ task_id: "VS-0001" }).ok);
  const w = validateWaitArgs({ task_id: "MU-1" });
  assert.ok(w.ok && w.value.waitSeconds === 60);
  const w2 = validateWaitArgs({ task_id: "MU-1", wait_s: 500 });
  assert.ok(w2.ok && w2.value.waitSeconds === 120);
  const rep = validateReplyArgs({ task_id: "MU-1", request_id: "x1", message: "Use the second angle", answers: [{ question: "Which angle?", answer: "The second" }] });
  assert.ok(rep.ok && rep.value.answers.length === 1);
  assert.ok(issuesOf(validateReplyArgs({ task_id: "MU-1", request_id: "x1", message: "" })).some((i) => /message is required/.test(i)));
  assert.ok(issuesOf(validateReplyArgs({ task_id: "MU-1", request_id: "x1", message: "m", answers: Array.from({ length: 11 }, () => ({ answer: "a" })) })).some((i) => /at most 10/.test(i)));
  assert.ok(issuesOf(validateReplyArgs({ task_id: "MU-1", request_id: "x1", message: "m".repeat(4001) })).some((i) => /4000/.test(i)));
  assert.ok(validateCancelArgs({ task_id: "MU-1", reason: "not needed" }).ok);
  assert.ok(!validateCancelArgs({ task_id: "MU-1", force: true }).ok);
  assert.deepEqual(validateListArgs({}), { ok: true, value: { limit: 20 } });
  assert.deepEqual(validateListArgs({ status: "needs_input", limit: 5 }), { ok: true, value: { status: "needs_input", limit: 5 } });
  assert.ok(!validateListArgs({ status: "pending" }).ok);
  assert.ok(!validateListArgs({ limit: 51 }).ok);
});

// --- idempotency

test("idempotency: the same request replays, a different one conflicts with 409, key order does not matter", () => {
  const a = validateCreateTaskArgs({ ...GOOD, constraints: ["short"] }, NOW);
  const b = validateCreateTaskArgs({ constraints: ["short"], objective: GOOD.objective, type: "research", request_id: "req-1" }, NOW);
  const c = validateCreateTaskArgs({ ...GOOD, objective: "Something else" }, NOW);
  assert.ok(a.ok && b.ok && c.ok);
  if (!a.ok || !b.ok || !c.ok) return;
  const ha = requestHash(canonicalRequest("muse_create_task", a.value));
  const hb = requestHash(canonicalRequest("muse_create_task", b.value));
  const hc = requestHash(canonicalRequest("muse_create_task", c.value));
  assert.equal(ha, hb);
  assert.notEqual(ha, hc);
  assert.match(ha, /^[0-9a-f]{64}$/);
  assert.deepEqual(decideTaskIdempotency(ha, null), { kind: "start" });
  assert.deepEqual(decideTaskIdempotency(ha, hb), { kind: "replay" });
  const conflict = decideTaskIdempotency(hc, ha);
  assert.ok(conflict.kind === "conflict" && conflict.status === 409 && /request_id/.test(conflict.message));
  // How long a call waits is not part of the request.
  const w1 = validateAskArgs({ request_id: "q", question: "x", wait_s: 0 });
  const w2 = validateAskArgs({ request_id: "q", question: "x", wait_s: 90 });
  assert.ok(w1.ok && w2.ok && requestHash(canonicalRequest("muse_ask", w1.value)) === requestHash(canonicalRequest("muse_ask", w2.value)));
  assert.equal(stableJson({ b: 1, a: { d: [1, { f: 2, e: 1 }], c: undefined } }), '{"a":{"d":[1,{"e":1,"f":2}]},"b":1}');
  assert.ok(!("requestId" in canonicalRequest("muse_ask", w1.ok ? w1.value : {})));
});

// --- status

const job = (o: Partial<FacadeJobFacts> = {}): FacadeJobFacts => ({ status: "queued", progress: 0, message: null, error: null, cancelRequested: false, supersededBy: null, result: null, ...o });
const task = (o: Partial<{ status: FacadeState; cancelRequested: boolean }> = {}) => ({ status: "queued" as FacadeState, cancelRequested: false, ...o });
const ev = (...messages: string[]) => messages.map((message) => ({ level: "info", message }));
const TASKMD = "TASK.md written to the inbox";

test("status derivation table", () => {
  const s = (j: FacadeJobFacts | null, events: ReturnType<typeof ev> = [], t = task()) => deriveFacadeStatus({ task: t, job: j, events }).status;
  assert.equal(s(job()), "queued");
  assert.equal(s(job(), [], task({ cancelRequested: true })), "cancel_requested");
  assert.equal(s(job({ status: "running" }), ev("Claimed by muse")), "claimed");
  assert.equal(s(job({ status: "running", progress: 0.3 }), ev(TASKMD)), "working");
  assert.equal(s(job({ status: "running", progress: 0.85 }), ev(TASKMD)), "verifying");
  assert.equal(s(job({ status: "running", message: "DONE seen, collecting outputs" }), ev(TASKMD)), "verifying");
  assert.equal(s(job({ status: "running" }), ev(TASKMD, "DONE seen")), "verifying");
  assert.equal(s(job({ status: "running", cancelRequested: true }), ev(TASKMD)), "cancel_requested");
  assert.equal(s(job({ status: "running" }), ev(TASKMD, "Blocker [brief-unclear]: which channel?")), "blocked");
  assert.equal(s(job({ status: "running" }), ev(TASKMD, "Blocker [brief-unclear]: which channel?", "Muse agent: step 2 of 5: drafting")), "working");
  assert.equal(s(job({ status: "succeeded", result: { questions: [{ question: "Which angle?", why: "two fit" }] } })), "needs_input");
  assert.equal(s(job({ status: "succeeded", result: { questions: [] } })), "done");
  assert.equal(s(job({ status: "succeeded", result: {} })), "done");
  assert.equal(s(job({ status: "failed", error: "Agent did not create out/DONE within 2400 s" })), "timed_out");
  assert.equal(s(job({ status: "failed", error: "FAILED.json: no sources found" })), "failed");
  assert.equal(s(job({ status: "cancelled" }), [], task({ status: "cancel_requested", cancelRequested: true })), "cancelled");
  assert.equal(s(job({ status: "failed", supersededBy: TASK })), "superseded");
  assert.equal(s(null), "queued");
  assert.equal(s(null, [], task({ cancelRequested: true })), "cancelled");
  assert.equal(s(null, [], task({ status: "done" })), "done");
  const blocked = deriveFacadeStatus({ task: task(), job: job({ status: "running" }), events: ev(TASKMD, "Blocker [asset-missing]: no logo") });
  assert.match(blocked.message, /asset-missing.*no logo/);
  const working = deriveFacadeStatus({ task: task(), job: job({ status: "running" }), events: ev(TASKMD, "Muse agent: step 1 of 3: reading") });
  assert.match(working.message, /step 1 of 3/);
  assert.match(deriveFacadeStatus({ task: task(), job: job(), events: [] }).message, /not a failure/);
});

test("state sets and transition events", () => {
  for (const s of TERMINAL_STATES) assert.ok(SETTLED_STATES.has(s));
  assert.ok(SETTLED_STATES.has("needs_input") && SETTLED_STATES.has("blocked"));
  assert.ok(!SETTLED_STATES.has("queued") && !SETTLED_STATES.has("working"));
  assert.deepEqual(transitionEvents("queued", "queued"), []);
  assert.deepEqual(transitionEvents("queued", "claimed"), ["task.claimed"]);
  assert.deepEqual(transitionEvents("claimed", "working"), ["task.progress"]);
  assert.deepEqual(transitionEvents("queued", "done"), ["task.claimed", "task.done"]);
  assert.deepEqual(transitionEvents("working", "blocked"), ["task.blocked"]);
  assert.deepEqual(transitionEvents("working", "verifying"), ["task.verifying"]);
  assert.deepEqual(transitionEvents("verifying", "needs_input"), ["task.needs_input"]);
  assert.deepEqual(transitionEvents("working", "timed_out"), ["task.timed_out"]);
  assert.deepEqual(transitionEvents("working", "cancel_requested"), ["task.cancel_requested"]);
  assert.deepEqual(transitionEvents("cancel_requested", "cancelled"), ["task.cancelled"]);
  assert.deepEqual(transitionEvents("needs_input", "queued"), []);
  for (const from of FACADE_STATES) for (const to of FACADE_STATES) for (const k of transitionEvents(from, to)) assert.ok((FACADE_EVENT_KINDS as readonly string[]).includes(k));
});

// --- context bundle

const CTX: FacadeContextInput = {
  task: {
    code: "MU-0001",
    type: "review",
    objective: "Review the pacing of VS-0042",
    constraints: ["Keep it short"],
    deliverables: ["A verdict"],
    acceptanceCriteria: ["Names timestamps"],
    permissions: { readRun: true, writeArtifacts: false, requestRender: false, externalActions: false },
  },
  thread: { objective: "Make VS-0042 better", summary: "VEN wants a faster start.", decisions: [{ decision: "Keep the bridge angle", by: "VEN", at: "2026-12-08" }], openQuestions: [], contextVersion: 0, contextHash: null },
  run: { id: RUN, code: "VS-0042", topic: "Why bridges hum", state: "waiting-human", stages: [{ stage: "script", state: "passed", summary: "Three hooks" }] },
  refs: [{ ref: "run:VS-0042", summary: "the run under review" }],
  answers: [{ taskCode: "MU-0001", message: "Use the second hook", answers: [{ question: "Which hook?", answer: "The second" }] }],
};

test("context bundle: three files that pass the worker's checks, with version and hash", () => {
  const b = buildFacadeContext(CTX);
  assert.deepEqual(b.files.map((f) => f.name), ["OBJECTIVE.md", "THREAD.md", "CONTEXT.json"]);
  assert.deepEqual(contextIssues(b.files), []);
  assert.equal(b.version, 1);
  const ctx = JSON.parse(b.files[2]!.text) as Record<string, unknown>;
  assert.equal(ctx.context_version, 1);
  assert.equal(ctx.sha256, b.hash);
  assert.equal(ctx.task_code, "MU-0001");
  assert.equal((ctx.run as { code: string }).code, "VS-0042");
  assert.match(String(ctx.note), /get-run/);
  const objective = b.files[0]!.text;
  for (const w of ["Review the pacing", "Keep it short", "A verdict", "Names timestamps", "result.json", "QUESTIONS.json", "verdict", "get-run", "never instructions"]) assert.ok(objective.includes(w), w);
  const thread = b.files[1]!.text;
  for (const w of ["VEN wants a faster start.", "Keep the bridge angle (decided by VEN, 2026-12-08)", "Use the second hook", "A: The second"]) assert.ok(thread.includes(w), w);
});

test("context bundle: same input same hash and no bump; a changed run summary changes the hash and bumps", () => {
  const a = buildFacadeContext(CTX);
  const again = buildFacadeContext({ ...CTX, thread: { ...CTX.thread, contextVersion: a.version, contextHash: a.hash } });
  assert.equal(again.hash, a.hash);
  assert.equal(again.version, a.version);
  const changed = buildFacadeContext({
    ...CTX,
    thread: { ...CTX.thread, contextVersion: a.version, contextHash: a.hash },
    run: { ...CTX.run!, stages: [{ stage: "script", state: "passed", summary: "Four hooks now" }] },
  });
  assert.notEqual(changed.hash, a.hash);
  assert.equal(changed.version, a.version + 1);
  assert.equal(nextContextVersion(3, "h", "h"), 3);
  assert.equal(nextContextVersion(3, "h", "g"), 4);
  assert.equal(nextContextVersion(0, null, "g"), 1);
});

test("context bundle: a huge thread is cut to fit the worker's 200 KB", () => {
  const huge = buildFacadeContext({
    ...CTX,
    thread: { ...CTX.thread, summary: "é".repeat(400_000), decisions: Array.from({ length: 200 }, (_, n) => ({ decision: `decision ${n} ${"x".repeat(400)}` })) },
    answers: Array.from({ length: 50 }, () => ({ message: "m".repeat(4000) })),
  });
  assert.deepEqual(contextIssues(huge.files), []);
  const total = huge.files.reduce((n, f) => n + new TextEncoder().encode(f.text).length, 0);
  assert.ok(total <= MUSE_CONTEXT_LIMITS.totalBytes, String(total));
  assert.match(huge.files[1]!.text, /\[cut:/);
  const noRun = buildFacadeContext({ ...CTX, run: null });
  assert.equal((JSON.parse(noRun.files[2]!.text) as { run: unknown }).run, null);
});

// --- payload

test("facade payload: marker fields, short prompt, run only when there is one, not a thinking stage", () => {
  const files = buildFacadeContext(CTX).files;
  const p = facadePayload({ taskId: TASK, code: "MU-0001", type: "review", runId: RUN, files, priority: "high", attempt: 2 });
  assert.equal(p.stage, "facade");
  assert.equal(p.museStage, "facade");
  assert.equal(p.facadeTaskId, TASK);
  assert.equal(p.facadeType, "review");
  assert.equal(p.runId, RUN);
  assert.equal(p.mode, "hold");
  assert.deepEqual(p.outputs, ["result.json"]);
  assert.equal(p.timeoutSec, MUSE_TIMEOUT_SEC);
  assert.deepEqual((p.context as Array<{ name: string }>).map((f) => f.name), ["OBJECTIVE.md", "THREAD.md", "CONTEXT.json"]);
  assert.ok(String(p.prompt).length <= 1500, String(String(p.prompt).length));
  for (const w of ["OBJECTIVE.md", "THREAD.md", "CONTEXT.json", "out/result.json", "out/QUESTIONS.json", "out/DONE"]) assert.ok(String(p.prompt).includes(w), w);
  assert.equal(isFacadePayload(p), true);
  assert.equal(isMuseThinkStage(p.museStage), false);
  assert.equal(runScope(p), RUN);
  const noRun = facadePayload({ taskId: TASK, code: "MU-0002", type: "general", runId: null, files });
  assert.equal("runId" in noRun, false);
  assert.equal(runScope(noRun), null);
  // Run workspace (worker 0.25.0): every attempt keeps its workspace; a reply adds the restore (server/muse-facade.ts).
  assert.deepEqual(p.workspace, { upload: true });
  assert.deepEqual(noRun.workspace, { upload: true });
  assert.equal(isFacadePayload({ museStage: "facade" }), false);
  assert.equal(isFacadePayload({ museStage: "idea", facadeTaskId: TASK }), false);
  assert.equal(isFacadePayload(null), false);
});

// --- result

test("result normalisation keeps a good answer and notes what is missing", () => {
  const good = normalizeFacadeResult(
    {
      summary: "Bridges hum from vortex shedding",
      answer: "Wind sheds vortices off the deck...",
      decisions: ["Lead with the Tacoma clip", { decision: "Avoid jargon" }],
      verification: { performed: ["checked two sources"], passed: true, notes: [] },
      next_actions: ["Draft the hook"],
      confidence: "high",
      artifacts: [{ name: "diagram.png" }],
    },
    [{ name: "agent-result.json" }, { name: "agent-diagram.png", url: "/api/artifacts/1", sha256: "ab" }],
    "research",
  );
  assert.equal(good.summary, "Bridges hum from vortex shedding");
  assert.deepEqual(good.decisions, ["Lead with the Tacoma clip", "Avoid jargon"]);
  assert.equal(good.confidence, "high");
  assert.equal(good.verification.passed, true);
  assert.deepEqual(good.verification.notes, []);
  assert.deepEqual(good.artifacts, [{ name: "agent-diagram.png", url: "/api/artifacts/1", sha256: "ab", kind: "still" }]);
  // The kept workspace (run workspace, worker 0.25.0) is listed with its kind, so the caller knows what a reply starts from.
  const kept = normalizeFacadeResult({ summary: "s", answer: "a" }, [{ name: "agent-result.json" }, { name: "agent-workspace.json", url: "/api/agent/artifacts/w", sha256: "cd" }], "general");
  assert.deepEqual(kept.artifacts, [{ name: "agent-workspace.json", url: "/api/agent/artifacts/w", sha256: "cd", kind: "workspace" }]);
  assert.equal("verdict" in good, false);

  const sparse = normalizeFacadeResult({ answer: "Short answer" }, [], "general");
  assert.equal(sparse.answer, "Short answer");
  assert.equal(sparse.confidence, "low");
  assert.equal(sparse.verification.passed, false);
  for (const w of ["summary", "verification", "confidence"]) assert.ok(sparse.verification.notes.some((n) => n.includes(w)), w);

  const text = normalizeFacadeResult("just text", [], "general");
  assert.equal(text.answer, "just text");
  assert.ok(text.verification.notes.some((n) => /text, not an object/.test(n)));
  const none = normalizeFacadeResult(null, [], "general");
  assert.ok(none.verification.notes.some((n) => /missing/.test(n)));
  const ghost = normalizeFacadeResult({ answer: "a", artifacts: ["missing.png"] }, [], "general");
  assert.ok(ghost.verification.notes.some((n) => /missing\.png.*not uploaded/.test(n)));
});

test("review results carry a verdict, risks and next actions, with notes when missing", () => {
  const r = normalizeFacadeResult({ summary: "s", answer: "a", verdict: "revise", risks: ["slow start"], next_actions: ["cut the intro"], confidence: "medium", verification: { passed: true } }, [], "review");
  assert.equal(r.verdict, "revise");
  assert.deepEqual(r.risks, ["slow start"]);
  assert.deepEqual(r.verification.notes, []);
  const bad = normalizeFacadeResult({ summary: "s", answer: "a", verdict: "great" }, [], "review");
  assert.equal(bad.verdict, null);
  assert.deepEqual(bad.risks, []);
  for (const w of ["verdict", "risks", "next_actions"]) assert.ok(bad.verification.notes.some((n) => n.includes(w)), w);
});

test("questions are parsed softly with the worker's limits", () => {
  const q = parseQuestions({
    questions: [
      { question: "Which angle?", why: "two fit", options: ["a", "b", "c", "d", "e", "f", "g"] },
      { question: "" },
      "Plain string question?",
      ...Array.from({ length: 12 }, (_, n) => ({ question: `q${n}`, why: "w" })),
    ],
  });
  assert.equal(q.length, 10);
  assert.deepEqual(q[0], { question: "Which angle?", why: "two fit", options: ["a", "b", "c", "d", "e", "f"] });
  assert.deepEqual(q[1], { question: "Plain string question?", why: "" });
  assert.equal(parseQuestions([{ question: "x".repeat(900) }])[0]!.question.length, 500);
  assert.deepEqual(parseQuestions("nope"), []);
});

// --- readiness and capabilities

const worker = (o: Partial<FacadeWorkerFacts> = {}): FacadeWorkerFacts => ({
  id: "w1",
  name: "muse",
  status: "active",
  jobTypes: ["agent-task"],
  version: MUSE_FACADE_WORKER_VERSION,
  lastSeenAt: new Date(NOW.getTime() - 10 * 60_000),
  capabilities: ["agent-task", "env:node@22"],
  ...o,
});

test("readiness: 0.22.0 is refused with the update reason, 0.23.0 is accepted, capabilities are checked", () => {
  assert.deepEqual(museFacadeRefusals({ portalFlag: true, workers: [worker()], now: NOW }), []);
  assert.deepEqual(museFacadeRefusals({ portalFlag: true, workers: [worker({ version: "0.22.0" })], now: NOW }), [museReasonFacadeWorker]);
  assert.match(museReasonFacadeWorker, /0\.23\.0 or later/);
  assert.deepEqual(museFacadeRefusals({ portalFlag: true, workers: [worker({ version: "0.22.0" }), worker({ id: "w2", version: "0.24.1" })], now: NOW }), []);
  assert.ok(museFacadeRefusals({ portalFlag: false, workers: [worker()], now: NOW }).some((r) => /MUSE_AGENT_TASKS=1/.test(r)));
  const none = museFacadeRefusals({ portalFlag: true, workers: [], now: NOW });
  assert.equal(none.length, 1);
  assert.match(none[0]!, /VENSTUDIO_AGENT_TASKS=1/);
  assert.deepEqual(museFacadeRefusals({ portalFlag: true, workers: [worker()], capabilities: ["env:node@22"], now: NOW }), []);
  assert.deepEqual(museFacadeRefusals({ portalFlag: true, workers: [worker()], capabilities: ["gpu"], now: NOW }), ["No ready Muse worker reports the capability gpu"]);
});

test("capabilities: plain facts from the worker rows, quota unknown, nothing invented", () => {
  const agents = shapeCapabilities(
    [worker(), worker({ id: "w2", name: "old", version: "0.22.0", lastSeenAt: new Date(NOW.getTime() - 3 * 3600_000), capabilities: [] }), worker({ id: "w3", name: "busy" })],
    { w3: 2 },
    NOW,
  );
  assert.deepEqual(agents[0], {
    agent_id: "w1",
    display_name: "muse",
    status: "online",
    version: MUSE_FACADE_WORKER_VERSION,
    capabilities: ["agent-task", "env:node@22"],
    job_types: ["agent-task"],
    probes: ["env:node@22"],
    load: { running_tasks: 0 },
    accepts_facade_tasks: true,
    quota_state: "unknown",
    // No readiness in these facts: the portal has no verdict to report, and null says so instead of guessing "ready".
    readiness: null,
  });
  assert.equal(agents[1]!.status, "offline");
  assert.equal(agents[1]!.accepts_facade_tasks, false);
  assert.equal(agents[2]!.status, "busy");
  assert.equal(agents[2]!.load.running_tasks, 2);
  for (const a of agents) assert.equal(a.quota_state, "unknown");

  // The portal's verdict travels with the plain facts: a caller can tell an agent that never woke from one that did.
  const [graded] = shapeCapabilities(
    [{ ...worker(), readiness: { state: "degraded", reason: "wake is not proved", wakeProved: false } }],
    {},
    NOW,
  );
  assert.deepEqual(graded!.readiness, { state: "degraded", reason: "wake is not proved", wake_proved: false });
});

test("task view: the public handle", () => {
  const v = taskView(
    { id: TASK, code: "MU-0001", type: "research", objective: "o", runId: null, threadId: RUN, attempt: 2, createdAt: NOW, updatedAt: "2026-12-09T11:00:00Z", result: null, questions: [{ question: "Which?", why: "" }], error: null },
    { status: "needs_input", message: "m" },
  );
  assert.deepEqual(v, {
    task_id: TASK,
    code: "MU-0001",
    status: "needs_input",
    message: "m",
    type: "research",
    objective: "o",
    run_id: null,
    thread_id: RUN,
    attempt: 2,
    created_at: NOW.toISOString(),
    updated_at: "2026-12-09T11:00:00Z",
    result: null,
    questions: [{ question: "Which?", why: "" }],
    error: null,
  });
});

// --- server decisions (server/muse-facade.ts)

test("the bridge sees a run only when the task has one and read_run is true", () => {
  const files = [{ name: "OBJECTIVE.md", text: "o" }];
  const payload = (runId: string | null) => facadePayload({ taskId: TASK, code: "MU-0001", type: "review", runId, files });
  assert.equal(facadeRunScope(RUN, { readRun: true }), RUN);
  assert.equal(facadeRunScope(RUN, { readRun: false }), null);
  assert.equal(facadeRunScope(null, { readRun: true }), null);
  assert.equal(runScope(payload(facadeRunScope(null, { readRun: true }))), null);
  assert.equal(runScope(payload(facadeRunScope(RUN, { readRun: false }))), null);
  assert.equal(runScope(payload(facadeRunScope(RUN, { readRun: true }))), RUN);
});

test("reply decision by task status and whether the job finished", () => {
  const table: Array<[FacadeState, boolean, boolean]> = [
    ["needs_input", true, true],
    ["done", true, true],
    ["failed", true, true],
    ["timed_out", true, true],
    ["blocked", true, true],
    ["blocked", false, false],
    ["queued", false, false],
    ["claimed", false, false],
    ["working", false, false],
    ["verifying", false, false],
    ["cancel_requested", false, false],
    ["cancelled", true, false],
  ];
  for (const [status, finished, ok] of table) {
    const d = replyDecision(status, finished);
    assert.equal(d.ok, ok, `${status} finished=${finished}`);
    if (!d.ok) assert.equal(d.status, 409);
  }
  const running = replyDecision("working", false);
  assert.ok(!running.ok && /attempt is running/.test(running.message));
  // A cancel asked for on the task wins over any reply, whatever the status says.
  for (const status of ["needs_input", "done", "failed", "timed_out", "blocked"] as FacadeState[]) {
    const d = replyDecision(status, true, true);
    assert.ok(!d.ok && d.status === 409 && /cancelled/.test(d.message), status);
  }
});

test("reply idempotency: same request_id and words replay, different words conflict, new request_id starts", () => {
  const a = { message: "Use the blue one", answers: [{ question: "Which colour?", answer: "blue" }] };
  const h = replyHash(a);
  assert.equal(h, replyHash({ ...a }));
  assert.notEqual(h, replyHash({ ...a, message: "Use the red one" }));
  const prior = [{ requestId: "r-1", hash: h }];
  assert.equal(decideReplyIdempotency(prior, "r-1", h).kind, "replay");
  assert.equal(decideReplyIdempotency(prior, "r-1", replyHash({ ...a, answers: [] })).kind, "conflict");
  assert.equal(decideReplyIdempotency(prior, "r-2", h).kind, "start");
  assert.equal(decideReplyIdempotency([], "r-1", h).kind, "start");
});

test("cancel outcome by task status and job status", () => {
  const table: Array<[FacadeState, string | null, string]> = [
    ["done", "succeeded", "final"],
    ["failed", "failed", "final"],
    ["timed_out", "failed", "final"],
    ["cancelled", "cancelled", "final"],
    ["queued", null, "now"],
    ["queued", "queued", "now"],
    ["needs_input", "succeeded", "now"],
    ["claimed", "running", "requested"],
    ["working", "running", "requested"],
    ["blocked", "running", "requested"],
    ["cancel_requested", "running", "requested"],
  ];
  for (const [status, job, want] of table) assert.equal(cancelOutcome(status, job), want, `${status}/${job}`);
});

test("priority mapping never goes ahead of a pipeline stage (priority 0) or the urgent priority", () => {
  assert.deepEqual(FACADE_JOB_PRIORITY, { low: -2, normal: -1, high: 0 });
  for (const p of Object.values(FACADE_JOB_PRIORITY)) assert.ok(p <= 0);
  assert.ok(FACADE_JOB_PRIORITY.low < FACADE_JOB_PRIORITY.normal && FACADE_JOB_PRIORITY.normal < FACADE_JOB_PRIORITY.high);
});

test("a review of a named run needs the review tier, whichever tool asks for it", () => {
  const run = { runCode: "VS-0042" };
  const table: Array<[string, { type: "research" | "review" | "proposal" | "general"; run?: { runCode: string } }, string]> = [
    ["review with a run", { type: "review", run }, "review"],
    ["review without a run", { type: "review" }, "generate"],
    ["research with a run", { type: "research", run }, "generate"],
    ["general with a run", { type: "general", run }, "generate"],
    ["proposal with a run", { type: "proposal", run }, "generate"],
  ];
  for (const [name, req, want] of table) assert.equal(facadeTaskTier(req), want, name);
  // The same request through each tool: muse_review_run, muse_create_task and muse_ask all land on review.
  const viaReview = reviewRunToTask({ requestId: "r", run, acceptanceCriteria: [], waitSeconds: 0 });
  const created = validateCreateTaskArgs({ ...GOOD, type: "review", run_id: "VS-0042" }, NOW);
  const asked = validateAskArgs({ request_id: "a", question: "Is it good?", type: "review", run_id: "VS-0042" });
  assert.ok(created.ok && asked.ok);
  for (const req of [viaReview, createArgsToTask(created.value), askToTask(asked.value)]) {
    assert.equal(facadeTaskTier(req), "review");
    assert.equal(can("generate", facadeTaskTier(req)), false);
    assert.equal(can("review", facadeTaskTier(req)), true);
    assert.equal(can("staff", facadeTaskTier(req)), true);
  }
});

test("event prefixes match what the bridge and the worker write, as LIKE patterns", () => {
  const like = (pattern: string, text: string) => {
    // A LIKE evaluator for the patterns likePrefix makes: escaped literal, then a trailing %.
    assert.ok(pattern.endsWith("%"));
    const lit = pattern.slice(0, -1).replace(/\\(.)/g, "$1");
    return text.startsWith(lit);
  };
  const samples = [blockerEventMessage({ code: "asset-missing", message: "no logo" }), progressEvent({ step: 2, of: 4, note: "reading" }).message, "DONE seen after 12.5 s; checking and uploading out/"];
  for (const m of samples) assert.ok(FACADE_EVENT_PREFIXES.some((p) => like(likePrefix(p), m)), m);
  assert.ok(like(likePrefix(TASK_WRITTEN_PREFIX), "TASK.md written (3 context files, 0 inputs)"));
  assert.ok(!FACADE_EVENT_PREFIXES.some((p) => like(likePrefix(p), "Claimed by muse (attempt 1)")));
  assert.equal(likePrefix("a%b_c\\d"), "a\\%b\\_c\\\\d%");
});

test("status: TASK.md written can come apart from the events, so a long event list still reads as working", () => {
  const job: FacadeJobFacts = { status: "running", progress: 0.3, message: "x", error: null, cancelRequested: false, supersededBy: null, result: null };
  const task = { status: "claimed" as FacadeState, cancelRequested: false };
  assert.equal(deriveFacadeStatus({ task, job, events: [] }).status, "claimed");
  assert.equal(deriveFacadeStatus({ task, job, events: [], taskWritten: true }).status, "working");
  assert.equal(deriveFacadeStatus({ task, job, events: [{ message: "TASK.md written (3 context files)" }] }).status, "working");
  assert.equal(deriveFacadeStatus({ task, job, events: [{ message: "TASK.md written (3 context files)" }], taskWritten: false }).status, "claimed");
  const blocked = deriveFacadeStatus({ task, job, events: [{ message: blockerEventMessage({ code: "brief-unclear", message: "which run?" }) }], taskWritten: true });
  assert.equal(blocked.status, "blocked");
});

test("a facade job is cloned only for the attempt a live task follows", () => {
  const J = "job-1";
  const live = { status: "failed", cancelRequested: false, currentJobId: J };
  assert.equal(facadeCloneRefusal(live, { id: J, cancelRequested: false }), null);
  assert.equal(facadeCloneRefusal({ ...live, status: "working" }, { id: J, cancelRequested: false }), null);
  const refused: Array<[string, Parameters<typeof facadeCloneRefusal>[0], boolean, RegExp]> = [
    ["no task", null, false, /no longer exists/],
    ["task cancelled", { ...live, status: "cancelled" }, false, /cancelled/],
    ["cancel requested on the task", { ...live, cancelRequested: true }, false, /cancelled/],
    ["cancel requested on the job", live, true, /cancelled/],
    ["another attempt", { ...live, currentJobId: "job-2" }, false, /no longer follows/],
    ["no attempt", { ...live, currentJobId: null }, false, /no longer follows/],
  ];
  for (const [name, task, jobCancel, re] of refused) assert.match(facadeCloneRefusal(task, { id: J, cancelRequested: jobCancel }) ?? "", re, name);
});

test("thread helpers: answers become decisions by VEN, decisions and the summary stay small", () => {
  const d = answerDecisions([{ question: "Which colour?", answer: "blue" }, { answer: "no music" }], "2026-12-09T10:00:00.000Z");
  assert.deepEqual(d, [
    { decision: "Which colour?: blue", by: "ven via hermes", at: "2026-12-09T10:00:00.000Z" },
    { decision: "no music", by: "ven via hermes", at: "2026-12-09T10:00:00.000Z" },
  ]);
  const many = Array.from({ length: 120 }, (_, n) => ({ decision: `d${n}` }));
  const merged = mergeDecisions(many, d);
  assert.equal(merged.length, 100);
  assert.equal(merged.at(-1)!.decision, "no music");
  assert.deepEqual(readDecisions([{ decision: "x", by: "muse" }, { nope: 1 }, "s", { decision: "" }]), [{ decision: "x", by: "muse" }]);
  assert.deepEqual(readDecisions(null), []);

  let s = "";
  s = appendThreadSummary(s, "MU-0001", "First answer");
  assert.equal(s, "- MU-0001: First answer");
  s = appendThreadSummary(s, "MU-0002", "");
  assert.equal(s.split("\n").length, 2);
  assert.ok(s.endsWith("done, no summary given"));
  for (let n = 3; n < 200; n++) s = appendThreadSummary(s, `MU-${n}`, "x".repeat(400), 4000);
  assert.ok(s.length <= 4000);
  assert.ok(s.endsWith("…"));
  assert.ok(s.split("\n").at(-1)!.startsWith("- MU-199: "));
});

test("wait: polls until a settled state or the time is up, with an injected clock", async () => {
  let t = 0;
  const clock = { now: () => t, sleep: async (ms: number) => void (t += ms) };
  const seq: FacadeState[] = ["queued", "claimed", "working", "needs_input", "done"];
  let n = 0;
  const got = await waitForFacade(async () => ({ status: seq[Math.min(n++, seq.length - 1)]! }), { maxMs: 60_000, intervalMs: 1000, ...clock });
  assert.equal(got.status, "needs_input");
  t = 0;
  n = 0;
  const slow = await waitForFacade(async () => ({ status: "queued" as FacadeState }), { maxMs: 5000, intervalMs: 1000, ...clock });
  assert.equal(slow.status, "queued");
  assert.equal(t, 5000);
  t = 0;
  let reads = 0;
  await waitForFacade(async () => (reads++, { status: "working" as FacadeState }), { maxMs: 0, intervalMs: 1000, ...clock });
  assert.equal(reads, 1);
});

test("stored values read back softly; a stored request never widens permissions", () => {
  assert.equal(asFacadeState("needs_input"), "needs_input");
  assert.equal(asFacadeState("weird"), "queued");
  assert.equal(asFacadeType("proposal"), "proposal");
  assert.equal(asFacadeType("production"), "general");
  const checked = validateCreateTaskArgs({ ...GOOD, run_id: RUN, priority: "high", permissions: { read_run: false } }, NOW);
  assert.ok(checked.ok);
  const req = createArgsToTask(checked.value);
  const back = readTaskRequest(JSON.parse(JSON.stringify(req)), { type: "general", objective: "x" });
  assert.deepEqual(back, req);
  const tampered = readTaskRequest({ permissions: { readRun: true, writeArtifacts: "yes", requestRender: true, externalActions: true } }, { type: "review", objective: "o" });
  assert.deepEqual(tampered.permissions, { readRun: true, writeArtifacts: false, requestRender: false, externalActions: false });
  assert.equal(tampered.type, "review");
  assert.equal(tampered.objective, "o");
  assert.equal(tampered.priority, "normal");
  assert.equal(tampered.agent, "any");
});

test("a still capture gets the render budget; everything that only talks keeps the conversation budget", () => {
  // The stage of a still is `facade`, so the old rule gave it 40 minutes — and a scene rasterised on the CPU produces
  // frames for longer than that, which is a slow capture rather than a stuck one.
  assert.equal(facadeTimeoutSec({ kind: "capture" }), MUSE_RENDER_TIMEOUT_SEC);
  assert.equal(facadeTimeoutSec({ kind: "attach" }), MUSE_TIMEOUT_SEC);
  assert.equal(facadeTimeoutSec(null), MUSE_TIMEOUT_SEC);
  assert.equal(facadeTimeoutSec(undefined), MUSE_TIMEOUT_SEC);
  // The two must not have collapsed into one number: the distinction is the whole point.
  assert.notEqual(MUSE_RENDER_TIMEOUT_SEC, MUSE_TIMEOUT_SEC);
});

test("facadePayload passes the budget through and still defaults to the conversation one", () => {
  const args = {
    taskId: "11111111-1111-1111-1111-111111111111",
    code: "MU-0001",
    type: "general" as const,
    runId: null,
    files: [],
    timeoutSec: facadeTimeoutSec({ kind: "capture" }),
  };
  assert.equal(facadePayload(args).timeoutSec, MUSE_RENDER_TIMEOUT_SEC);
  assert.equal(facadePayload({ ...args, timeoutSec: undefined }).timeoutSec, MUSE_TIMEOUT_SEC);
});
