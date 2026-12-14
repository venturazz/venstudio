import { test } from "node:test";
import assert from "node:assert/strict";
import { createArgsFromForm, detailQuietText, eventLabel, formRequestId, linesOf, QUIET_TEXT, sizeLabel, taskActions } from "./muse-task-detail.ts";
import { validateCreateTaskArgs } from "./muse-facade.ts";

test("linesOf keeps one item per non-empty line", () => {
  assert.deepEqual(linesOf(" a \r\n\n b\n"), ["a", "b"]);
  assert.deepEqual(linesOf(undefined), []);
});

test("createArgsFromForm leaves out empty optional fields and passes the create validator", () => {
  const args = createArgsFromForm({ requestId: formRequestId("1234"), type: "research", objective: " Find ideas ", acceptance: "one\ntwo", readRun: false });
  assert.equal(args.objective, "Find ideas");
  assert.equal("constraints" in args, false);
  assert.deepEqual(args.acceptance_criteria, ["one", "two"]);
  assert.deepEqual(args.permissions, { read_run: false });
  const checked = validateCreateTaskArgs(args);
  assert.equal(checked.ok, true);
});

test("createArgsFromForm with a run and read_run is accepted", () => {
  const args = createArgsFromForm({ requestId: "portal-x", type: "review", objective: "Review it", runId: "VS-0042", readRun: true, priority: "high" });
  const checked = validateCreateTaskArgs(args);
  assert.equal(checked.ok, true);
});

test("an empty objective is refused by the validator", () => {
  assert.equal(validateCreateTaskArgs(createArgsFromForm({ requestId: "portal-x", type: "general", objective: "  " })).ok, false);
});

test("eventLabel words and fallback", () => {
  assert.equal(eventLabel("task.hermes_answered"), "Hermes answered");
  assert.equal(eventLabel("task.something_new"), "task.something_new");
});

test("taskActions: reply only when needs_input, cancel until the end, none for viewers", () => {
  assert.deepEqual(taskActions({ status: "needs_input", canEdit: true }), { reply: true, cancel: true });
  assert.deepEqual(taskActions({ status: "working", canEdit: true }), { reply: false, cancel: true });
  assert.deepEqual(taskActions({ status: "done", canEdit: true }), { reply: false, cancel: false });
  assert.deepEqual(taskActions({ status: "cancel_requested", canEdit: true }), { reply: false, cancel: false });
  assert.deepEqual(taskActions({ status: "needs_input", canEdit: false }), { reply: false, cancel: false });
});

test("detailQuietText uses the standard wording after 30 quiet minutes only", () => {
  const now = new Date("2026-01-01T12:00:00Z");
  assert.equal(detailQuietText({ status: "working", lastProgressAt: "2026-01-01T11:00:00Z", now })?.text, QUIET_TEXT);
  assert.equal(detailQuietText({ status: "working", lastProgressAt: "2026-01-01T11:50:00Z", now }), null);
  assert.equal(detailQuietText({ status: "queued", lastProgressAt: "2026-01-01T09:00:00Z", now }), null);
  assert.equal(QUIET_TEXT, "Muse may be waiting in its own chat. Open the Muse chat and approve, or cancel this task.");
});

test("sizeLabel", () => {
  assert.equal(sizeLabel(10), "10 B");
  assert.equal(sizeLabel(2048), "2.0 KB");
  assert.equal(sizeLabel(3 * 1024 * 1024), "3.0 MB");
  assert.equal(sizeLabel(-1), "");
});
