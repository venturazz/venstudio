import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  AGENT_WAKE_MAX_ATTEMPTS,
  AGENT_WAKE_RETRY_MS,
  agentWakeCommand,
  hookStatus,
  runtimeReport,
  scanInbox,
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
  assert.equal(r.wakeMechanism, "none", "no command and no hook: nothing here wakes the agent");
  assert.equal(r.hookId, null);
  assert.equal(r.waiting, 1);
  assert.equal(r.staleInboxTasks, 0);
  assert.ok(["systemd", "cron", "none"].includes(r.scheduler));
  await writeFile(path.join(h, "app", "agent-wake"), "true\n");
  const pinned = await runtimeReport(h, "hold");
  assert.equal(pinned.agentWake, true);
  assert.equal(pinned.wakeMechanism, "command");
});

test("a folder nobody touched for seven hours is an antique, not work", async () => {
  const h = await home();
  const mk = async (name: string, ageHours: number, extra: string | null = null) => {
    const d = path.join(h, "inbox", name);
    await mkdir(path.join(d, "out"), { recursive: true });
    const task = path.join(d, "TASK.md");
    await writeFile(task, "task");
    const when = new Date(Date.now() - ageHours * 3600_000);
    await utimes(task, when, when);
    if (extra) await writeFile(path.join(d, "out", extra), "{}");
  };
  await mk("fresh", 0);
  await mk("last-night", 7);
  await mk("retired", 9, "CANCELLED");
  await mk("done", 9, "DONE");
  const scan = await scanInbox(h);
  assert.equal(scan.waiting, 1, "only the fresh folder is work");
  assert.equal(scan.stale, 1, "the untouched one is a leftover");
  assert.equal(await waitingInboxCount(h), 1);
});

test("the hook is the wake this fleet has, and its poll marker is the proof it runs", async () => {
  const h = await home();
  assert.deepEqual(await hookStatus(h), { present: false, enabled: false, lastPoll: null, source: "none", declaredId: null });
  await mkdir(path.join(h, "agent-hooks"), { recursive: true });
  await writeFile(path.join(h, "agent-hooks", "venstudio-inbox.sh"), "#!/usr/bin/env bash\n");
  assert.deepEqual(
    await hookStatus(h),
    { present: true, enabled: false, lastPoll: null, source: "script", declaredId: null },
    "a file is not proof of a running hook",
  );
  await mkdir(path.join(h, "logs"), { recursive: true });
  await writeFile(path.join(h, "logs", "hook-poll"), "");
  const running = await hookStatus(h);
  assert.equal(running.present, true);
  assert.equal(running.enabled, true);
  assert.equal(running.source, "script");
  assert.match(String(running.lastPoll), /^\d{4}-\d{2}-\d{2}T/);
});

test("a native hook with no script is still a wake: the agent runs it, and the owner declares it", async () => {
  // Muse_01's shape: the agent's own hook is enabled, no agent-hooks/venstudio-inbox.sh was ever written. Before the
  // declaration the machine read as "nothing wakes this" — which is the assumption that refused its profile.
  const h = await home();
  assert.equal((await hookStatus(h)).source, "none");
  await mkdir(path.join(h, "app"), { recursive: true });
  await writeFile(path.join(h, "app", "agent-hook"), "venstudio-inbox\n");
  const declared = await hookStatus(h);
  assert.deepEqual(declared, { present: false, enabled: true, lastPoll: null, source: "native", declaredId: "venstudio-inbox" });
  const r = await runtimeReport(h, "hold");
  assert.equal(r.wakeMechanism, "muse-hook");
  assert.equal(r.hookId, "venstudio-inbox", "the declared id, not null");
  assert.equal(r.hookEnabled, true);

  // Junk in the declaration is not a hook: it is a file that says nothing.
  await writeFile(path.join(h, "app", "agent-hook"), "Not A Hook Id\n");
  assert.equal((await hookStatus(h)).source, "none");
  assert.equal((await hookStatus(h)).enabled, false);
});

test("a poll mark alone proves a hook ran, even with no script and no declaration", async () => {
  const h = await home();
  await mkdir(path.join(h, "logs"), { recursive: true });
  await writeFile(path.join(h, "logs", "hook-poll"), "");
  const st = await hookStatus(h);
  assert.equal(st.source, "native");
  assert.equal(st.enabled, true, "fresh mark: something ran the hook now");
  assert.equal(st.declaredId, null);
  const r = await runtimeReport(h, "hold");
  assert.equal(r.wakeMechanism, "muse-hook");
  assert.equal(r.hookId, null, "a mark does not name a hook");
});

test("a hooked machine that also has last week's folders reports the hook, not a missing command", async () => {
  const h = await home();
  await mkdir(path.join(h, "agent-hooks"), { recursive: true });
  await mkdir(path.join(h, "logs"), { recursive: true });
  await mkdir(path.join(h, "inbox", "ancient"), { recursive: true });
  await writeFile(path.join(h, "agent-hooks", "venstudio-inbox.sh"), "#!/usr/bin/env bash\n");
  await writeFile(path.join(h, "logs", "hook-poll"), "");
  const task = path.join(h, "inbox", "ancient", "TASK.md");
  await writeFile(task, "task");
  const old = new Date(Date.now() - 10 * 3600_000);
  await utimes(task, old, old);
  const r = await runtimeReport(h, "hold");
  assert.equal(r.agentWake, false, "no shell command is pinned on these machines");
  assert.equal(r.wakeMechanism, "muse-hook");
  assert.equal(r.hookId, "venstudio-inbox");
  assert.equal(r.hookEnabled, true);
  assert.equal(r.waiting, 0, "the antique is not work");
  assert.equal(r.staleInboxTasks, 1);
});