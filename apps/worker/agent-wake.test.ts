import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  AGENT_WAKE_MAX_ATTEMPTS,
  AGENT_WAKE_RETRY_MS,
  agentWakeCommand,
  runtimeReport,
  wakeAgent,
  wakeDue,
  waitingInboxCount,
} from "./venstudio-worker.ts";

async function home(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), "venstudio-wake-"));
}

test("a machine with no pinned command has nothing to wake with", async () => {
  const h = await home();
  assert.equal(await agentWakeCommand(h), null);
  const r = await wakeAgent({ home: h, taskDir: path.join(h, "inbox", "j1") });
  assert.equal(r.ok, false);
  assert.match(r.reason ?? "", /no agent-wake command/);
});

test("the pinned command is the first real line, not comments", async () => {
  const h = await home();
  await mkdir(path.join(h, "app"), { recursive: true });
  await writeFile(path.join(h, "app", "agent-wake"), "# how to start the agent\n\n  claude -p --dangerously-skip-permissions  \n");
  assert.equal(await agentWakeCommand(h), "claude -p --dangerously-skip-permissions");
});

test("wakeDue: immediately once, then five minutes apart, three times at most", () => {
  const t0 = Date.parse("2026-12-17T01:00:00.000Z");
  assert.equal(wakeDue({ attempts: 0, lastAt: null, lastError: null }, t0), true);
  assert.equal(wakeDue({ attempts: 1, lastAt: new Date(t0).toISOString(), lastError: null }, t0 + 1000), false);
  assert.equal(wakeDue({ attempts: 1, lastAt: new Date(t0).toISOString(), lastError: null }, t0 + AGENT_WAKE_RETRY_MS), true);
  assert.equal(wakeDue({ attempts: AGENT_WAKE_MAX_ATTEMPTS, lastAt: null, lastError: null }, t0), false);
});

test("a wake runs the owner's command once and records it, and a second poll is not due", async () => {
  const h = await home();
  await mkdir(path.join(h, "app"), { recursive: true });
  await writeFile(path.join(h, "app", "agent-wake"), "true\n");
  const taskDir = path.join(h, "inbox", "job-1");
  await mkdir(taskDir, { recursive: true });
  const calls: { cmd: string; cwd: string }[] = [];
  const run = async (cmd: string, cwd: string) => {
    calls.push({ cmd, cwd });
  };
  const now = Date.parse("2026-12-17T01:00:00.000Z");
  assert.deepEqual(await wakeAgent({ home: h, taskDir, now, run }), { ok: true });
  assert.deepEqual(calls, [{ cmd: "true", cwd: taskDir }]);
  const state = JSON.parse(await readFile(path.join(h, "app", "agent-wake-state.json"), "utf8"));
  assert.equal(state.attempts, 1);
  assert.equal(state.lastAt, new Date(now).toISOString());
  const again = await wakeAgent({ home: h, taskDir, now: now + 1000, run });
  assert.equal(again.ok, false);
  assert.match(again.reason ?? "", /not due/);
  assert.equal(calls.length, 1);
});

test("a command that throws is recorded as the failure the page shows", async () => {
  const h = await home();
  await mkdir(path.join(h, "app"), { recursive: true });
  await writeFile(path.join(h, "app", "agent-wake"), "nope\n");
  const r = await wakeAgent({
    home: h,
    taskDir: h,
    run: async () => {
      throw new Error("claude: command not found");
    },
  });
  assert.equal(r.ok, false);
  assert.match(r.reason ?? "", /claude: command not found/);
  const state = JSON.parse(await readFile(path.join(h, "app", "agent-wake-state.json"), "utf8"));
  assert.match(state.lastError, /command not found/);
});

test("only a folder with TASK.md and neither DONE nor FAILED.json is waiting", async () => {
  const h = await home();
  const mk = async (name: string, files: string[]) => {
    const d = path.join(h, "inbox", name);
    await mkdir(path.join(d, "out"), { recursive: true });
    for (const f of files) await writeFile(path.join(d, f), f === "TASK.md" ? "task" : "{}");
  };
  await mk("waiting", ["TASK.md"]);
  await mk("done", ["TASK.md", "out/DONE"]);
  await mk("failed", ["TASK.md", "out/FAILED.json"]);
  await mkdir(path.join(h, "inbox", "notask"), { recursive: true });
  assert.equal(await waitingInboxCount(h), 1);
  assert.equal(await waitingInboxCount(path.join(h, "nope")), 0);
});

test("the claim's runtime report carries the mode, the waiting count and whether a wake exists", async () => {
  const h = await home();
  await mkdir(path.join(h, "app"), { recursive: true });
  await mkdir(path.join(h, "inbox", "job-1"), { recursive: true });
  await writeFile(path.join(h, "inbox", "job-1", "TASK.md"), "task");
  const r = await runtimeReport(h, "hold");
  assert.equal(r.mode, "hold");
  assert.equal(r.agentWake, false);
  assert.equal(r.waiting, 1);
  assert.ok(["systemd", "cron", "none"].includes(r.scheduler));
  await writeFile(path.join(h, "app", "agent-wake"), "true\n");
  assert.equal((await runtimeReport(h, "hold")).agentWake, true);
});