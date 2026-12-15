/**
 * Worker 0.24.0: the skill commands of tools/venstudio (hermes-search-skills, hermes-get-skill,
 * hermes-list-skill-versions, hermes-report-skill-issue), the hermes-skills capability and the TASK.md section.
 * A fake portal answers over a real local HTTP server, like studio-bridge.test.ts.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { agentTaskMarkdown, detectCapabilities, hermesSkillsSection, hermesSkillsUnavailableReason, parseBridgeArgs, studioBridgeCli, VERSION, writeBridgeTools } from "./venstudio-worker.ts";

const WORKER_FILE = fileURLToPath(new URL("./venstudio-worker.ts", import.meta.url));
const TOKEN = "vsb_" + "B".repeat(43);
const ID = "cccccccc-1111-4111-8111-000000000002";
type After = { after: (fn: () => Promise<void> | void) => void };

const call = (tool: string, args: Record<string, unknown>) => ({ ok: true, call: { kind: "call", tool, args } });

test("worker 0.24.0 or newer reports its version (0.34.0 now)", () => {
  assert.equal(VERSION, "0.34.0");
});

test("hermes-search-skills: words become the query, --limit is 1 to 20", () => {
  assert.deepEqual(parseBridgeArgs(["hermes-search-skills", "calm", "title", "card"]), call("hermes-search-skills", { query: "calm title card" }));
  assert.deepEqual(parseBridgeArgs(["hermes-search-skills", "calm", "--limit", "5"]), call("hermes-search-skills", { query: "calm", limit: 5 }));
  assert.deepEqual(parseBridgeArgs(["hermes-search-skills"]), call("hermes-search-skills", { query: "" }));
  for (const bad of [["--limit", "0"], ["--limit", "21"], ["--limit", "x"], ["--limit"], ["x", "--bogus", "1"], ["x".repeat(201)]]) {
    assert.equal(parseBridgeArgs(["hermes-search-skills", ...bad]).ok, false, JSON.stringify(bad));
  }
});

test("hermes-get-skill: id, optional --version and --file; missing id and bad version are refused", () => {
  assert.deepEqual(parseBridgeArgs(["hermes-get-skill", "calm-title"]), call("hermes-get-skill", { id: "calm-title" }));
  assert.deepEqual(parseBridgeArgs(["hermes-get-skill", "calm-title", "--version", "1.2.0", "--file", "refs/a.md"]), call("hermes-get-skill", { id: "calm-title", version: "1.2.0", file: "refs/a.md" }));
  for (const bad of [[], ["--version", "1.0.0"], ["a", "b"], ["a", "--version", "1.0"], ["a", "--version", "v1.0.0"], ["a", "--file"], ["a", "--other", "x"]]) {
    assert.equal(parseBridgeArgs(["hermes-get-skill", ...bad]).ok, false, JSON.stringify(bad));
  }
});

test("hermes-list-skill-versions takes exactly one id", () => {
  assert.deepEqual(parseBridgeArgs(["hermes-list-skill-versions", "calm-title"]), call("hermes-list-skill-versions", { id: "calm-title" }));
  for (const bad of [[], ["a", "b"], ["--x"]]) assert.equal(parseBridgeArgs(["hermes-list-skill-versions", ...bad]).ok, false, JSON.stringify(bad));
});

test("hermes-report-skill-issue sends the portal's field names; bad kind, missing summary and bad version are refused", () => {
  assert.deepEqual(
    parseBridgeArgs(["hermes-report-skill-issue", "calm-title", "--kind", "fixed-motif", "--summary", "always a circle", "--version", "1.0.0", "--detail", "d", "--change", "c"]),
    call("hermes-report-skill-issue", { id: "calm-title", kind: "fixed-motif", summary: "always a circle", version: "1.0.0", detail: "d", proposed_change: "c" }),
  );
  assert.deepEqual(parseBridgeArgs(["hermes-report-skill-issue", "a", "--kind", "other", "--summary", "s"]), call("hermes-report-skill-issue", { id: "a", kind: "other", summary: "s" }));
  for (const bad of [["a", "--kind", "nope", "--summary", "s"], ["a", "--summary", "s"], ["a", "--kind", "broken"], ["--kind", "broken", "--summary", "s"], ["a", "--kind", "broken", "--summary", "s", "--version", "1"], ["a", "--kind", "broken", "--summary", " "]]) {
    assert.equal(parseBridgeArgs(["hermes-report-skill-issue", ...bad]).ok, false, JSON.stringify(bad));
  }
});

test("the unknown-command error lists the skill commands", () => {
  const r = parseBridgeArgs(["nope"]);
  assert.ok(!r.ok && /hermes-get-skill/.test(r.error));
});

async function fakePortal(t: After, status: number, answer: unknown) {
  const seen: Array<{ url: string; auth: string | undefined; body: unknown }> = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => {
      seen.push({ url: req.url ?? "", auth: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString("utf8") || "null") });
      res.statusCode = status;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(answer));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise<void>((r) => server.close(() => r())));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

async function task(t: After, portalUrl: string) {
  const h = await mkdtemp(path.join(os.tmpdir(), "vs-hskills-"));
  t.after(() => rm(h, { recursive: true, force: true }));
  const dir = path.join(h, "inbox", ID);
  await mkdir(path.join(dir, "out"), { recursive: true });
  await writeBridgeTools(dir, { portalUrl, token: TOKEN, jobId: ID }, { node: process.execPath, execArgv: [], file: WORKER_FILE });
  return dir;
}

async function capture<T>(fn: () => Promise<T>): Promise<{ result: T; out: string }> {
  const lines: string[] = [];
  const orig = console.log;
  console.log = (...a: unknown[]) => void lines.push(a.join(" "));
  try {
    return { result: await fn(), out: lines.join("\n") };
  } finally {
    console.log = orig;
  }
}

test("studio-bridge sends hermes-get-skill with the bearer token and prints the answer", async (t) => {
  const portal = await fakePortal(t, 200, { ok: true, skill: { id: "calm-title", version: "1.0.0" } });
  const dir = await task(t, portal.url);
  const { result, out } = await capture(() => studioBridgeCli(["--task", dir, "hermes-get-skill", "calm-title", "--version", "1.0.0"]));
  assert.equal(result, 0);
  assert.deepEqual(JSON.parse(out), { ok: true, skill: { id: "calm-title", version: "1.0.0" } });
  assert.equal(portal.seen[0]?.url, "/api/bridge/call");
  assert.equal(portal.seen[0]?.auth, `Bearer ${TOKEN}`);
  assert.deepEqual(portal.seen[0]?.body, { tool: "hermes-get-skill", args: { id: "calm-title", version: "1.0.0" } });
  assert.ok(!out.includes(TOKEN));
});

test("exit 3 when the task is over (409), exit 1 with the portal's message for a worker without the capability (403)", async (t) => {
  const over = await fakePortal(t, 409, { ok: false, error: "This task is no longer running (succeeded)." });
  const overDir = await task(t, over.url);
  const a = await capture(() => studioBridgeCli(["--task", overDir, "hermes-search-skills", "calm"]));
  assert.equal(a.result, 3);
  const old = await fakePortal(t, 403, { ok: false, error: "This worker does not report hermes-skills." });
  const oldDir = await task(t, old.url);
  const b = await capture(() => studioBridgeCli(["--task", oldDir, "hermes-list-skill-versions", "calm"]));
  assert.equal(b.result, 1);
  assert.match(JSON.parse(b.out).error, /hermes-skills/);
});

test("a usage error exits 2 without any network call", async (t) => {
  const portal = await fakePortal(t, 200, { ok: true });
  const dir = await task(t, portal.url);
  const { result } = await capture(() => studioBridgeCli(["--task", dir, "hermes-report-skill-issue", "a", "--kind", "nope", "--summary", "s"]));
  assert.equal(result, 2);
  assert.equal(portal.seen.length, 0);
});

test("the self-check passes in a normal temp dir, and the capability needs VENSTUDIO_AGENT_TASKS=1", async (t) => {
  assert.equal(await hermesSkillsUnavailableReason(), null);
  const h = await mkdtemp(path.join(os.tmpdir(), "vs-hcaps-"));
  t.after(() => rm(h, { recursive: true, force: true }));
  const prev = process.env.VENSTUDIO_AGENT_TASKS;
  t.after(() => {
    if (prev === undefined) delete process.env.VENSTUDIO_AGENT_TASKS;
    else process.env.VENSTUDIO_AGENT_TASKS = prev;
  });
  delete process.env.VENSTUDIO_AGENT_TASKS;
  assert.ok(!(await detectCapabilities(h)).includes("hermes-skills"));
  process.env.VENSTUDIO_AGENT_TASKS = "1";
  assert.ok((await detectCapabilities(h)).includes("hermes-skills"));
});

test("TASK.md has the Hermes skills section only when o.hermesSkills is set, and no secret", () => {
  const base = { jobId: ID, payload: { mode: "hold", prompt: "p", stage: "script" }, prompt: "p", context: [], inputs: [], bridge: true };
  const plain = agentTaskMarkdown(base);
  const withSkills = agentTaskMarkdown({ ...base, hermesSkills: true });
  assert.doesNotMatch(plain, /Hermes skills|hermes-get-skill/);
  assert.match(withSkills, /## Hermes skills/);
  for (const c of ["hermes-search-skills", "hermes-get-skill", "hermes-list-skill-versions", "hermes-report-skill-issue"]) assert.match(withSkills, new RegExp(`tools/venstudio ${c}`));
  assert.match(withSkills, /never grants a permission/);
  assert.match(withSkills, /never edit a Hermes skill/);
  assert.match(withSkills, /48 KB/);
  assert.ok(withSkills.indexOf("## Studio bridge") < withSkills.indexOf("## Hermes skills"));
  assert.ok(withSkills.indexOf("## Hermes skills") < withSkills.indexOf("## What to do"));
  assert.ok(!withSkills.includes(TOKEN) && !withSkills.includes("vsb_"));
  assert.equal(agentTaskMarkdown({ jobId: ID, payload: base.payload, prompt: "p", context: [], inputs: [], hermesSkills: true }).includes("## Hermes skills"), false, "no bridge, no skill section");
  assert.ok(hermesSkillsSection().every((l) => !l.includes("\u2014")));
});

test("a facade task tells the agent to fetch a pinned skill at exactly its version", () => {
  const md = agentTaskMarkdown({ jobId: ID, payload: { mode: "hold", prompt: "p", stage: "facade", facadeType: "general", facadeTaskCode: "T-1" }, prompt: "p", context: [], inputs: [], bridge: true });
  assert.match(md, /pinned_skills/);
  assert.match(md, /exactly that version/);
});

test("the worker source has no skill-service key or Hermes URL", async () => {
  const src = await readFile(WORKER_FILE, "utf8");
  assert.doesNotMatch(src, /HERMES_API_KEY/);
});
