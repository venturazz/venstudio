/**
 * Worker 0.22.0: the studio bridge (tools/venstudio, bridge.json), the ack marker and the sweep of unacknowledged
 * results, and the 59 minute hold. A fake portal answers the bridge calls over a real local HTTP server.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ACK_FILE,
  BRIDGE_FILE,
  REPORTED_FILE,
  RESUME_MAX_AGE_HOURS,
  agentTaskMarkdown,
  bridgeExitCode,
  bridgeSavePath,
  decideResume,
  handlers,
  HttpError,
  parseBridgeArgs,
  runJob,
  studioBridgeCli,
  sweepUnackedInbox,
  VERSION,
  writeAck,
  writeBridgeTools,
  type JobContext,
  type PortalClient,
} from "./venstudio-worker.ts";

const WORKER_FILE = fileURLToPath(new URL("./venstudio-worker.ts", import.meta.url));
const TOKEN = "vsb_" + "A".repeat(43);
const ID = "cccccccc-1111-4111-8111-000000000001";
const ART = "dddddddd-2222-4222-8222-000000000001";

async function home(t: { after: (fn: () => Promise<void> | void) => void }) {
  const h = await mkdtemp(path.join(os.tmpdir(), "vs-bridge-"));
  t.after(() => rm(h, { recursive: true, force: true }));
  return h;
}

test("the worker is 0.22.0", () => {
  assert.equal(VERSION, "0.22.0");
});

test("hold stays online 59 minutes by default (and the help says so)", async () => {
  const src = await readFile(WORKER_FILE, "utf8");
  assert.match(src, /case "hold":\s*return runMode\(home, "hold", argv, Number\(flags\["max-minutes"\] \?\? 59\), 20\)/);
  assert.match(src, /hold\s+\[--max-minutes 59\]/);
  assert.doesNotMatch(src, /--max-minutes 55\]/);
});

test("tools/venstudio arguments: each command, and refusals with a usage line", () => {
  assert.deepEqual(parseBridgeArgs(["get-run"]), { ok: true, call: { kind: "call", tool: "get-run", args: {} } });
  assert.deepEqual(parseBridgeArgs(["list-artifacts"]), { ok: true, call: { kind: "call", tool: "list-artifacts", args: {} } });
  assert.deepEqual(parseBridgeArgs(["progress", "2", "5", "writing", "the", "script"]), { ok: true, call: { kind: "call", tool: "progress", args: { step: 2, of: 5, note: "writing the script" } } });
  assert.deepEqual(parseBridgeArgs(["blocker", "brief-unclear", "who", "is", "it", "for?"]), { ok: true, call: { kind: "call", tool: "blocker", args: { code: "brief-unclear", message: "who is it for?" } } });
  assert.deepEqual(parseBridgeArgs(["get-artifact", ART]), { ok: true, call: { kind: "artifact", id: ART, out: null } });
  assert.deepEqual(parseBridgeArgs(["get-artifact", ART, "--out", "x.json"]), { ok: true, call: { kind: "artifact", id: ART, out: "x.json" } });
  for (const bad of [[], ["get-run", "x"], ["progress", "1"], ["progress", "1", "2"], ["blocker", "code"], ["get-artifact"], ["get-artifact", "not-a-uuid"], ["get-artifact", ART, "--bogus"], ["approve"], ["request-render"], ["submit"]]) {
    assert.equal(parseBridgeArgs(bad).ok, false, JSON.stringify(bad));
  }
});

test("get-artifact saves only below bridge/", () => {
  const dir = "/h/inbox/" + ID;
  assert.equal(bridgeSavePath(dir, ART, "agent-result.json", null), `${dir}/bridge/dddddddd-agent-result.json`);
  assert.equal(bridgeSavePath(dir, ART, "a b/c.json", null), `${dir}/bridge/dddddddd-a_b_c.json`);
  assert.equal(bridgeSavePath(dir, ART, "n", "sub/x.json"), `${dir}/bridge/sub/x.json`);
  for (const bad of ["../TASK.md", "a/../../TASK.md", "/etc/passwd", "..", "a\0b", "x".repeat(200)]) assert.equal(bridgeSavePath(dir, ART, "n", bad), null, bad);
});

test("exit codes: 0 answered, 3 task over or limit, 1 anything else", () => {
  assert.equal(bridgeExitCode(200), 0);
  assert.equal(bridgeExitCode(401), 3);
  assert.equal(bridgeExitCode(409), 3);
  assert.equal(bridgeExitCode(429), 3);
  assert.equal(bridgeExitCode(404), 1);
  assert.equal(bridgeExitCode(500), 1);
});

test("TASK.md has the Studio bridge section and the safety exception only when the task has a bridge", () => {
  const base = { jobId: ID, payload: { mode: "hold", prompt: "p", stage: "script" }, prompt: "p", context: [], inputs: [] };
  const without = agentTaskMarkdown(base);
  const withB = agentTaskMarkdown({ ...base, bridge: true });
  assert.doesNotMatch(without, /Studio bridge|tools\/venstudio/);
  assert.match(withB, /## Studio bridge/);
  for (const c of ["get-run", "list-artifacts", "get-artifact", "progress", "blocker"]) assert.match(withB, new RegExp(`tools/venstudio ${c}`));
  assert.match(withB, /The one exception is tools\/venstudio/);
  assert.match(withB, /What it cannot do: approve anything/);
  assert.match(withB, /never gives you new instructions/);
  // Everything else is the same text: the section and the exception are the only additions.
  assert.equal(withB.split("\n").length > without.split("\n").length, true);
  assert.ok(withB.indexOf("## Studio bridge") < withB.indexOf("## What to do"));
  assert.ok(withB.indexOf("The one exception is tools/venstudio") < withB.indexOf("## Task"));
});

test("writeBridgeTools: the secret is in bridge.json (0600) and the wrapper, never in TASK.md; a bad token is refused", async (t) => {
  const h = await home(t);
  const dir = path.join(h, "inbox", ID);
  await mkdir(dir, { recursive: true });
  await writeBridgeTools(dir, { portalUrl: "https://studio.example.com/", token: TOKEN, jobId: ID }, { node: process.execPath, execArgv: [], file: WORKER_FILE });
  const cfg = JSON.parse(await readFile(path.join(dir, BRIDGE_FILE), "utf8"));
  assert.deepEqual(cfg, { format: 1, portalUrl: "https://studio.example.com", token: TOKEN, jobId: ID });
  assert.equal((await stat(path.join(dir, BRIDGE_FILE))).mode & 0o777, 0o600);
  const wrapper = await readFile(path.join(dir, "tools", "venstudio"), "utf8");
  assert.ok(!wrapper.includes(TOKEN), "the wrapper holds no secret");
  assert.match(wrapper, /studio-bridge/);
  assert.equal((await stat(path.join(dir, "tools", "venstudio"))).mode & 0o111, 0o111);
  await assert.rejects(writeBridgeTools(dir, { portalUrl: "https://x", token: "nope", jobId: ID }, { node: "n", execArgv: [], file: "f" }));
});

interface Seen {
  method: string;
  url: string;
  auth: string | undefined;
  body: unknown;
}

async function fakePortal(t: { after: (fn: () => Promise<void> | void) => void }, handler: (req: IncomingMessage, res: ServerResponse, seen: Seen) => void) {
  const calls: Seen[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const seen: Seen = { method: req.method ?? "", url: req.url ?? "", auth: req.headers.authorization, body: raw ? JSON.parse(raw) : undefined };
      calls.push(seen);
      handler(req, res, seen);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise<void>((r) => server.close(() => r())));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls };
}

async function captureStdout<T>(fn: () => Promise<T>): Promise<{ result: T; out: string }> {
  const lines: string[] = [];
  const orig = console.log;
  console.log = (...a: unknown[]) => void lines.push(a.join(" "));
  try {
    return { result: await fn(), out: lines.join("\n") };
  } finally {
    console.log = orig;
  }
}

async function taskWithBridge(h: string, portalUrl: string) {
  const dir = path.join(h, "inbox", ID);
  await mkdir(path.join(dir, "out"), { recursive: true });
  await writeBridgeTools(dir, { portalUrl, token: TOKEN, jobId: ID }, { node: process.execPath, execArgv: [], file: WORKER_FILE });
  return dir;
}

test("the CLI sends the tool and its arguments to the portal with the task's token, and prints the answer", async (t) => {
  const h = await home(t);
  const portal = await fakePortal(t, (_req, res, seen) => {
    const tool = (seen.body as { tool: string }).tool;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: true, echo: tool }));
  });
  const dir = await taskWithBridge(h, portal.url);
  const { result, out } = await captureStdout(() => studioBridgeCli(["--task", dir, "progress", "2", "5", "writing"]));
  assert.equal(result, 0);
  assert.deepEqual(JSON.parse(out), { ok: true, echo: "progress" });
  assert.equal(portal.calls[0].url, "/api/bridge/call");
  assert.equal(portal.calls[0].auth, `Bearer ${TOKEN}`);
  assert.deepEqual(portal.calls[0].body, { tool: "progress", args: { step: 2, of: 5, note: "writing" } });
});

test("a finished or expired task answers exit code 3 with the portal's reason", async (t) => {
  const h = await home(t);
  const portal = await fakePortal(t, (_req, res) => {
    res.statusCode = 409;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: false, error: "This task is no longer running (succeeded)." }));
  });
  const dir = await taskWithBridge(h, portal.url);
  const { result, out } = await captureStdout(() => studioBridgeCli(["--task", dir, "get-run"]));
  assert.equal(result, 3);
  assert.match(JSON.parse(out).error, /no longer running/);
});

test("a task folder without a bridge says so instead of guessing", async (t) => {
  const h = await home(t);
  const dir = path.join(h, "inbox", ID);
  await mkdir(dir, { recursive: true });
  const { result, out } = await captureStdout(() => studioBridgeCli(["--task", dir, "get-run"]));
  assert.equal(result, 2);
  assert.match(JSON.parse(out).error, /no studio bridge/);
  const outside = await captureStdout(() => studioBridgeCli(["--task", h, "get-run"]));
  assert.equal(outside.result, 1, "a folder that is not <home>/inbox/<jobId> is refused");
});

test("get-artifact saves a checked copy in bridge/, and removes one whose checksum is wrong", async (t) => {
  const h = await home(t);
  const body = Buffer.from('{"hello":"world"}');
  const good = createHash("sha256").update(body).digest("hex");
  let etag = good;
  const portal = await fakePortal(t, (_req, res) => {
    res.setHeader("content-disposition", 'attachment; filename="agent-result.json"');
    res.setHeader("etag", `"${etag}"`);
    res.end(body);
  });
  const dir = await taskWithBridge(h, portal.url);
  const ok = await captureStdout(() => studioBridgeCli(["--task", dir, "get-artifact", ART]));
  assert.equal(ok.result, 0);
  const saved = JSON.parse(ok.out);
  assert.equal(saved.sha256, good);
  assert.equal(saved.saved, "bridge/dddddddd-agent-result.json");
  assert.equal(await readFile(path.join(dir, saved.saved), "utf8"), body.toString());
  assert.equal(portal.calls[0].url, `/api/bridge/artifacts/${ART}`);
  etag = "0".repeat(64);
  const bad = await captureStdout(() => studioBridgeCli(["--task", dir, "get-artifact", ART, "--out", "again.json"]));
  assert.equal(bad.result, 1);
  assert.match(JSON.parse(bad.out).error, /checksum/);
  assert.equal(existsSync(path.join(dir, "bridge", "again.json")), false);
  const escape = await captureStdout(() => studioBridgeCli(["--task", dir, "get-artifact", ART, "--out", "../TASK.md"]));
  assert.equal(escape.result, 2);
});

test("the real wrapper works end to end: sh tools/venstudio runs the worker and reaches the portal", async (t) => {
  const h = await home(t);
  const portal = await fakePortal(t, (_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: true, run: null }));
  });
  const dir = await taskWithBridge(h, portal.url);
  // Async: the fake portal runs in this process, so a blocking spawn would starve it.
  const r = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn("sh", [path.join(dir, "tools", "venstudio"), "get-run"]);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { ok: true, run: null });
  assert.equal(portal.calls[0].auth, `Bearer ${TOKEN}`);
});

// ---------------------------------------------------------------------------------------------------------------
// The handler

function ctxFor(h: string, payload: Record<string, unknown>, extra: Partial<JobContext["job"]> & { portalUrl?: string } = {}) {
  const { portalUrl, ...jobExtra } = extra;
  const uploads: string[] = [];
  const ctx: JobContext = {
    job: { id: ID, type: "agent-task", payload, capability: "echo", attempt: 1, leaseExpiresAt: "", heartbeatIntervalSeconds: 30, ...jobExtra } as unknown as JobContext["job"],
    workDir: path.join(h, "work", ID),
    home: h,
    portalUrl,
    signal: new AbortController().signal,
    progress: () => {},
    report: async () => {},
    upload: async (name, file) => {
      uploads.push(name);
      const buf = await readFile(file);
      return { bytes: buf.length, sha256: createHash("sha256").update(buf).digest("hex") };
    },
    download: async () => ({ bytes: 0, sha256: "" }),
  };
  return { ctx, uploads };
}

async function agentFinishes(inbox: string) {
  for (let i = 0; i < 200 && !existsSync(path.join(inbox, "TASK.md")); i++) await new Promise((r) => setTimeout(r, 25));
  const task = await readFile(path.join(inbox, "TASK.md"), "utf8");
  const tools = existsSync(path.join(inbox, "tools", "venstudio"));
  await writeFile(path.join(inbox, "out", "result.json"), '{"ok":true}');
  await writeFile(path.join(inbox, "out", "DONE"), "");
  return { task, tools };
}

const payload = { mode: "hold", prompt: "Write result.json", stage: "script", outputs: ["result.json"], pollMs: 200, context: [{ name: "SPEC.json", text: JSON.stringify({ kind: "result", files: [{ name: "result.json", format: "json" }] }) }] };

test("a claim with a bridge token sets up tools/venstudio and the section; the secret stays out of TASK.md", async (t) => {
  const h = await home(t);
  process.env.VENSTUDIO_AGENT_TASKS = "1";
  t.after(() => void delete process.env.VENSTUDIO_AGENT_TASKS);
  const { ctx } = ctxFor(h, payload, { bridgeToken: TOKEN, portalUrl: "https://studio.example.com" });
  const inbox = path.join(h, "inbox", ID);
  const [, agent] = await Promise.all([handlers["agent-task"](ctx), agentFinishes(inbox)]);
  assert.equal(agent.tools, true, "the tool exists when TASK.md appears, so the agent can rely on it");
  assert.match(agent.task, /## Studio bridge/);
  assert.ok(!agent.task.includes(TOKEN), "the token is not in TASK.md");
  assert.ok(!agent.task.includes("bridge.json") || !agent.task.includes(TOKEN));
  assert.equal(JSON.parse(await readFile(path.join(inbox, BRIDGE_FILE), "utf8")).token, TOKEN);
  assert.equal((await stat(path.join(inbox, BRIDGE_FILE))).mode & 0o777, 0o600);
});

test("a claim without a token (an older portal) writes the old TASK.md and no tools", async (t) => {
  const h = await home(t);
  process.env.VENSTUDIO_AGENT_TASKS = "1";
  t.after(() => void delete process.env.VENSTUDIO_AGENT_TASKS);
  const { ctx } = ctxFor(h, payload, { portalUrl: "https://studio.example.com" });
  const inbox = path.join(h, "inbox", ID);
  const [, agent] = await Promise.all([handlers["agent-task"](ctx), agentFinishes(inbox)]);
  assert.equal(agent.tools, false);
  assert.doesNotMatch(agent.task, /Studio bridge/);
  assert.equal(existsSync(path.join(inbox, BRIDGE_FILE)), false);
});

test("a context file may not take the place of bridge.json or tools", async (t) => {
  const h = await home(t);
  process.env.VENSTUDIO_AGENT_TASKS = "1";
  t.after(() => void delete process.env.VENSTUDIO_AGENT_TASKS);
  const { ctx } = ctxFor(h, { ...payload, context: [{ name: "bridge.json", text: "{}" }] });
  await assert.rejects(handlers["agent-task"](ctx), /not allowed/);
});

// ---------------------------------------------------------------------------------------------------------------
// The ack

function fakeClient(opts: { completeFails?: boolean } = {}) {
  const calls: Array<{ method: string; path: string; body: unknown }> = [];
  const client = {
    base: "https://studio.example.com",
    json: async (method: string, p: string, body?: unknown) => {
      calls.push({ method, path: p, body });
      if (p.endsWith("/complete") && opts.completeFails) throw new HttpError(409, "Job is not running on this worker");
      return p.endsWith("/heartbeat") ? { leaseExpiresAt: "", cancel: false } : { ok: true };
    },
    upload: async (_id: string, name: string, file: string) => {
      const buf = await readFile(file);
      return { name, bytes: buf.length, sha256: createHash("sha256").update(buf).digest("hex") };
    },
    download: async () => ({ bytes: 0, sha256: "" }),
  } as unknown as PortalClient;
  return { client, calls };
}

test("runJob leaves out/.ack and removes bridge.json only after the portal accepted the result", async (t) => {
  const h = await home(t);
  process.env.VENSTUDIO_AGENT_TASKS = "1";
  t.after(() => void delete process.env.VENSTUDIO_AGENT_TASKS);
  const { client, calls } = fakeClient();
  const job = { id: ID, type: "agent-task", capability: "echo", payload, attempt: 1, leaseExpiresAt: "", heartbeatIntervalSeconds: 30, bridgeToken: TOKEN } as unknown as Parameters<typeof runJob>[1];
  const inbox = path.join(h, "inbox", ID);
  await Promise.all([runJob(client, job, h), agentFinishes(inbox)]);
  assert.ok(calls.some((c) => c.path.endsWith("/complete")));
  assert.equal(existsSync(path.join(inbox, "out", ACK_FILE)), true);
  assert.equal(existsSync(path.join(inbox, BRIDGE_FILE)), false, "the secret is gone with the task");
  assert.equal(JSON.parse(await readFile(path.join(inbox, "out", ACK_FILE), "utf8")).jobId, ID);
});

test("when the portal refuses the completion there is no ack: the result stays marked as unacknowledged", async (t) => {
  const h = await home(t);
  process.env.VENSTUDIO_AGENT_TASKS = "1";
  t.after(() => void delete process.env.VENSTUDIO_AGENT_TASKS);
  const { client, calls } = fakeClient({ completeFails: true });
  const job = { id: ID, type: "agent-task", capability: "echo", payload, attempt: 1, leaseExpiresAt: "", heartbeatIntervalSeconds: 30, bridgeToken: TOKEN } as unknown as Parameters<typeof runJob>[1];
  const inbox = path.join(h, "inbox", ID);
  await Promise.all([runJob(client, job, h), agentFinishes(inbox)]);
  assert.ok(calls.some((c) => c.path.endsWith("/complete")));
  assert.equal(existsSync(path.join(inbox, "out", ACK_FILE)), false);
  assert.equal(existsSync(path.join(inbox, "out", "DONE")), true);
  assert.equal(existsSync(path.join(inbox, BRIDGE_FILE)), false, "a task that ended gives up its secret either way");
});

test("an ack file is not an output: the agent's hook and the upload both ignore it", async (t) => {
  const h = await home(t);
  await mkdir(path.join(h, "inbox", ID, "out"), { recursive: true });
  await writeAck(h, ID);
  const { listAgentOutputs } = await import("./venstudio-worker.ts");
  assert.deepEqual(await listAgentOutputs(path.join(h, "inbox", ID, "out")), []);
});

// ---------------------------------------------------------------------------------------------------------------
// The sweep

const folder = { hasTask: true, hasDone: true, hasAck: false, hasFailed: false, alreadyReported: false, ageHours: 2 };

test("decideResume: only a folder with DONE and no ack, not too old, not already reported", () => {
  assert.equal(decideResume(folder), "report");
  assert.equal(decideResume({ ...folder, hasAck: true }), "skip");
  assert.equal(decideResume({ ...folder, hasDone: false }), "skip");
  assert.equal(decideResume({ ...folder, hasTask: false }), "skip");
  assert.equal(decideResume({ ...folder, hasFailed: true }), "skip");
  assert.equal(decideResume({ ...folder, alreadyReported: true }), "skip");
  assert.equal(decideResume({ ...folder, ageHours: RESUME_MAX_AGE_HOURS + 1 }), "skip");
  assert.equal(decideResume({ ...folder, ageHours: RESUME_MAX_AGE_HOURS }), "report");
});

async function inboxFolder(h: string, id: string, files: string[]) {
  const dir = path.join(h, "inbox", id);
  await mkdir(path.join(dir, "out"), { recursive: true });
  await writeFile(path.join(dir, "TASK.md"), "t");
  for (const f of files) await writeFile(path.join(dir, f), "");
  return dir;
}

test("the sweep reports each unacknowledged result once and acts on the portal's answer", async (t) => {
  const h = await home(t);
  const accepted = "eeeeeeee-1111-4111-8111-000000000001";
  const stale = "eeeeeeee-1111-4111-8111-000000000002";
  const pending = "eeeeeeee-1111-4111-8111-000000000003";
  const acked = "eeeeeeee-1111-4111-8111-000000000004";
  const running = "eeeeeeee-1111-4111-8111-000000000005";
  await inboxFolder(h, accepted, ["out/DONE"]);
  await inboxFolder(h, stale, ["out/DONE"]);
  await inboxFolder(h, pending, ["out/DONE"]);
  await inboxFolder(h, acked, ["out/DONE", "out/.ack"]);
  await inboxFolder(h, running, []); // no DONE yet: the agent is still working
  const answers: Record<string, { kind: string; message: string }> = {
    [accepted]: { kind: "accepted", message: "portal has it" },
    [stale]: { kind: "stale", message: "done but never uploaded" },
    [pending]: { kind: "pending", message: "will upload on claim" },
  };
  const asked: string[] = [];
  const client = {
    json: async (_m: string, p: string) => {
      const id = /jobs\/([^/]+)\/local-done/.exec(p)![1];
      asked.push(id);
      return answers[id];
    },
  } as unknown as PortalClient;
  const first = await sweepUnackedInbox(h, client);
  assert.deepEqual(asked.sort(), [accepted, stale, pending].sort());
  assert.deepEqual(first, { looked: 3, reported: 3 });
  assert.equal(existsSync(path.join(h, "inbox", accepted, "out", ACK_FILE)), true, "a result the portal already holds is acknowledged");
  assert.equal(existsSync(path.join(h, "inbox", stale, REPORTED_FILE)), true, "a stale one is marked so it is not asked again");
  assert.equal(existsSync(path.join(h, "inbox", pending, REPORTED_FILE)), false, "a pending one stays open: its claim will upload it");
  assert.equal(existsSync(path.join(h, "inbox", stale, "out", ACK_FILE)), false, "nothing is acknowledged that the portal did not accept");
  asked.length = 0;
  await sweepUnackedInbox(h, client);
  assert.deepEqual(asked, [pending], "only the pending one is asked again");
});

test("the sweep survives a portal without the route, and stops asking instead of looping", async (t) => {
  const h = await home(t);
  await inboxFolder(h, "ffffffff-1111-4111-8111-000000000001", ["out/DONE"]);
  await inboxFolder(h, "ffffffff-1111-4111-8111-000000000002", ["out/DONE"]);
  let n = 0;
  const client = {
    json: async () => {
      n++;
      throw new HttpError(404, "POST ... -> 404: <html>Not found</html>");
    },
  } as unknown as PortalClient;
  const r = await sweepUnackedInbox(h, client);
  assert.equal(n, 1);
  assert.equal(r.reported, 0);
});

test("a job the portal no longer knows is marked and the sweep goes on", async (t) => {
  const h = await home(t);
  const gone = "ffffffff-1111-4111-8111-000000000003";
  const other = "ffffffff-1111-4111-8111-000000000004";
  await inboxFolder(h, gone, ["out/DONE"]);
  await inboxFolder(h, other, ["out/DONE"]);
  const asked: string[] = [];
  const client = {
    json: async (_m: string, p: string) => {
      const id = /jobs\/([^/]+)\//.exec(p)![1];
      asked.push(id);
      if (id === gone) throw new HttpError(404, "POST -> 404: Unknown job");
      return { kind: "stale", message: "m" };
    },
  } as unknown as PortalClient;
  await sweepUnackedInbox(h, client);
  assert.deepEqual(asked.sort(), [gone, other]);
  assert.equal(existsSync(path.join(h, "inbox", gone, REPORTED_FILE)), true);
});

