import { test } from "node:test";
import assert from "node:assert/strict";
import { FACADE_EVENT_KINDS, FACADE_LIMITS, decideAutoContinue, deriveFacadeStatus, hermesContinueReply, hermesWaitView, lateAsksOf, LATE_ASK_GIVE_UP_SEC, type AskFact, type FacadeState, type LateAsk } from "./muse-facade.ts";

const END = new Date("2026-12-20T12:00:00Z");
const before = new Date("2026-12-20T11:59:00Z");
const after = new Date("2026-12-20T12:01:00Z");
const ask = (over: Partial<AskFact>): AskFact => ({ ticket: "HA-AAAAAAAA", status: "queued", error: null, resolvedAt: null, continuedAt: null, ...over });
const late = (over: Partial<LateAsk> = {}): LateAsk => ({ ticket: "HA-AAAAAAAA", status: "answered", error: null, continued: false, ...over });
const task = (over: Partial<{ status: FacadeState; cancelRequested: boolean; currentJobId: string | null }> = {}) => ({ status: "needs_input" as FacadeState, cancelRequested: false, currentJobId: "job-1", ...over });
const succeeded = { status: "succeeded", progress: 1, message: null, error: null, cancelRequested: false, supersededBy: null, result: { summary: "ok" } };

test("late asks: open at the end or settled after it; none without an end time", () => {
  assert.deepEqual(lateAsksOf([ask({ status: "queued" })], END).map((a) => a.ticket), ["HA-AAAAAAAA"]);
  assert.equal(lateAsksOf([ask({ status: "asking" })], END).length, 1);
  assert.equal(lateAsksOf([ask({ status: "answered", resolvedAt: after })], END).length, 1);
  assert.equal(lateAsksOf([ask({ status: "failed", resolvedAt: after, error: "x" })], END).length, 1);
  assert.equal(lateAsksOf([ask({ status: "answered", resolvedAt: before })], END).length, 0, "answered in time: Muse could read it");
  assert.equal(lateAsksOf([ask({ status: "queued" })], null).length, 0);
  assert.equal(lateAsksOf([ask({ status: "answered", resolvedAt: after, continuedAt: after })], END)[0]!.continued, true);
});

test("wait view: open ask, failed ask, unused answer, nothing", () => {
  assert.deepEqual(hermesWaitView([late({ status: "queued" })]), { status: "needs_input", message: "waiting for Hermes's answer to HA-AAAAAAAA" });
  assert.equal(hermesWaitView([late({ status: "asking", ticket: "HA-BBBBBBBB" })])?.message, "waiting for Hermes's answer to HA-BBBBBBBB");
  const failed = hermesWaitView([late({ status: "failed", error: "Hermes is not reachable" })]);
  assert.equal(failed?.status, "needs_input");
  assert.match(failed?.message ?? "", /Hermes is not reachable/);
  assert.equal(failed?.error, "Hermes is not reachable");
  assert.match(hermesWaitView([late()])?.message ?? "", /no follow-up attempt has started/);
  assert.equal(hermesWaitView([late({ continued: true })]), null);
  assert.equal(hermesWaitView([]), null);
  assert.equal(hermesWaitView([late({ status: "queued" }), late({ status: "failed", ticket: "HA-CCCCCCCC" })])?.message, "waiting for Hermes's answer to HA-AAAAAAAA", "an open ask comes first");
});

test("status: a succeeded job with an unanswered ask is needs_input, not done", () => {
  const input = { task: { status: "verifying" as FacadeState, cancelRequested: false }, job: succeeded, events: [] };
  assert.equal(deriveFacadeStatus(input).status, "done");
  const v = deriveFacadeStatus({ ...input, lateAsks: [late({ status: "queued" })] });
  assert.deepEqual(v, { status: "needs_input", message: "waiting for Hermes's answer to HA-AAAAAAAA" });
  assert.equal(deriveFacadeStatus({ ...input, lateAsks: [late({ continued: true })] }).status, "done");
  // A task already done is not reopened by an old ask.
  assert.equal(deriveFacadeStatus({ ...input, task: { status: "done", cancelRequested: false }, lateAsks: [late({ status: "queued" })] }).status, "done");
  // A job that failed stays failed whatever the asks say.
  assert.equal(deriveFacadeStatus({ ...input, job: { ...succeeded, status: "failed", error: "boom" }, lateAsks: [late({ status: "queued" })] }).status, "failed");
});

test("auto-continue: an answered late ask on a waiting task continues, once", () => {
  assert.deepEqual(decideAutoContinue({ task: task(), jobId: "job-1", ticket: "HA-AAAAAAAA", late: [late()] }), { action: "continue", tickets: ["HA-AAAAAAAA"] });
  assert.deepEqual(decideAutoContinue({ task: task(), jobId: "job-1", late: [late()] }), { action: "continue", tickets: ["HA-AAAAAAAA"] }, "from the job finish hook");
});

test("auto-continue: every case that must not continue", () => {
  const skip = (o: Parameters<typeof decideAutoContinue>[0]) => {
    const d = decideAutoContinue(o);
    return d.action === "skip" ? d.reason : "continue";
  };
  assert.equal(skip({ task: null, jobId: "job-1", ticket: "HA-AAAAAAAA", late: [late()] }), "no_task");
  assert.equal(skip({ task: task({ status: "cancelled" }), jobId: "job-1", ticket: "HA-AAAAAAAA", late: [late()] }), "cancelled");
  assert.equal(skip({ task: task({ cancelRequested: true }), jobId: "job-1", ticket: "HA-AAAAAAAA", late: [late()] }), "cancelled");
  assert.equal(skip({ task: task({ status: "cancel_requested" }), jobId: "job-1", ticket: "HA-AAAAAAAA", late: [late()] }), "cancelled");
  assert.equal(skip({ task: task({ currentJobId: "job-2" }), jobId: "job-1", ticket: "HA-AAAAAAAA", late: [late()] }), "superseded");
  assert.equal(skip({ task: task(), jobId: "job-1", ticket: "HA-AAAAAAAA", late: [late({ continued: true })] }), "already_continued");
  assert.equal(skip({ task: task(), jobId: "job-1", late: [late({ continued: true })] }), "already_continued");
  assert.equal(skip({ task: task(), jobId: "job-1", ticket: "HA-ZZZZZZZZ", late: [late()] }), "not_late");
  assert.equal(skip({ task: task(), jobId: "job-1", late: [] }), "not_late");
  assert.equal(skip({ task: task({ status: "done" }), jobId: "job-1", ticket: "HA-AAAAAAAA", late: [late()] }), "not_waiting");
  assert.equal(skip({ task: task({ status: "working" }), jobId: "job-1", ticket: "HA-AAAAAAAA", late: [late()] }), "not_waiting");
  assert.equal(skip({ task: task(), jobId: "job-1", ticket: "HA-AAAAAAAA", late: [late(), late({ ticket: "HA-BBBBBBBB", status: "asking" })] }), "still_waiting");
  assert.equal(skip({ task: task(), jobId: "job-1", ticket: "HA-AAAAAAAA", late: [late({ status: "failed", error: "x" })] }), "failed");
  assert.equal(skip({ task: task(), jobId: "job-1", ticket: "HA-AAAAAAAA", late: [late(), late({ ticket: "HA-BBBBBBBB", status: "failed", error: "x" })] }), "failed");
});

test("auto-continue: several answered asks continue together, the used one is left out", () => {
  const d = decideAutoContinue({ task: task(), jobId: "job-1", ticket: "HA-AAAAAAAA", late: [late(), late({ ticket: "HA-BBBBBBBB" }), late({ ticket: "HA-CCCCCCCC", continued: true })] });
  assert.deepEqual(d, { action: "continue", tickets: ["HA-AAAAAAAA", "HA-BBBBBBBB"] });
});

test("continue reply: answers carry the question and answer within the reply limits; the request id names the tickets", () => {
  const r = hermesContinueReply([{ ticket: "HA-AAAAAAAA", question: "q".repeat(900), answer: "a".repeat(9000) }, { ticket: "HA-BBBBBBBB", question: "Which?", answer: "This one" }]);
  assert.equal(r.requestId, "hermes-HA-AAAAAAAA+HA-BBBBBBBB");
  assert.match(r.message, /HA-AAAAAAAA, HA-BBBBBBBB/);
  assert.ok(r.message.length <= FACADE_LIMITS.replyChars);
  assert.ok(Buffer.byteLength(r.answers[0]!.answer) <= FACADE_LIMITS.answerChars);
  assert.ok(Buffer.byteLength(r.answers[0]!.question!) <= FACADE_LIMITS.itemChars);
  assert.deepEqual(r.answers[1], { question: "Which?", answer: "This one" });
  assert.equal(hermesContinueReply(Array.from({ length: 15 }, (_, i) => ({ ticket: `HA-${i}`, question: "q", answer: "a" }))).answers.length, FACADE_LIMITS.questions);
});

test("the continue event kind is known to the facade", () => {
  assert.ok((FACADE_EVENT_KINDS as readonly string[]).includes("task.hermes_continued"));
});

test("late asks: an ask open long after the job ended counts as failed, so the task asks VEN to reply", () => {
  const later = new Date(END.getTime() + (LATE_ASK_GIVE_UP_SEC + 1) * 1000);
  const soon = new Date(END.getTime() + 60 * 1000);
  assert.equal(lateAsksOf([ask({ status: "asking" })], END, soon)[0]!.status, "asking");
  const stale = lateAsksOf([ask({ status: "queued" })], END, later)[0]!;
  assert.equal(stale.status, "failed");
  assert.match(stale.error ?? "", /did not answer in time/);
  assert.match(hermesWaitView([stale])?.message ?? "", /Send a reply to continue/);
  assert.equal(lateAsksOf([ask({ status: "answered", resolvedAt: after })], END, later)[0]!.status, "answered");
});

test("auto-continue skips a task that also has questions for VEN", () => {
  const d = decideAutoContinue({ task: { ...task(), questionCount: 2 }, jobId: "job-1", ticket: "HA-AAAAAAAA", late: [late()] });
  assert.deepEqual(d, { action: "skip", reason: "has_questions" });
  assert.equal(decideAutoContinue({ task: { ...task(), questionCount: 0 }, jobId: "job-1", late: [late()] }).action, "continue");
});
