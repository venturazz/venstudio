import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CONNECTOR_KEY_PREFIX,
  CONNECTOR_LIMITS,
  CONNECTOR_TOOLS,
  CONNECTOR_TOOL_NAMES,
  CONNECTOR_UNAUTHENTICATED_BODY,
  FORBIDDEN_TOOL_NAMES,
  cleanKeyLabel,
  connectorKeyFromHeader,
  connectorKeyPrefix,
  connectorOpenApi,
  connectorSchoolIssue,
  connectorTool,
  connectorToolList,
  decideBodySize,
  decideConnectorRate,
  decideKeyAccess,
  decideOwnedScope,
  decideScope,
  accessModel,
  needsRunningTaskMessage,
  toolDescription,
  CONNECTOR_RECENT_JOBS,
  decideToolCapability,
  handleConnectorMcp,
  hashConnectorKey,
  newConnectorKey,
  parseConnectorBody,
  splitTask,
  withTaskParam,
  type OwnedJob,
  type RunningJob,
} from "./muse-connector.ts";
import { hashBridgeToken, newBridgeToken } from "./muse-bridge.ts";

const J1 = "11111111-1111-4111-8111-111111111111";
const J2 = "22222222-2222-4222-8222-222222222222";
const job = (id: string, extra: Partial<RunningJob> = {}): RunningJob => ({ id, taskCode: null, runCode: null, type: "agent-task", stage: null, ...extra });

test("a key is vsw_ plus 43 characters, hashed with sha256, and never equal twice", () => {
  const a = newConnectorKey();
  assert.match(a, /^vsw_[A-Za-z0-9_-]{43}$/);
  assert.notEqual(a, newConnectorKey());
  assert.equal(hashConnectorKey(a).length, 64);
  assert.equal(hashConnectorKey(a), hashConnectorKey(a));
  assert.notEqual(hashConnectorKey(a), a);
  assert.equal(connectorKeyPrefix(a), a.slice(0, 8));
  assert.ok(a.startsWith(CONNECTOR_KEY_PREFIX));
  // The hash is the same sha256 as the bridge's, but a bridge token is not a connector key.
  assert.equal(connectorKeyFromHeader(`Bearer ${newBridgeToken()}`), null);
  assert.notEqual(hashBridgeToken("x"), "");
});

test("the bearer header is read only in the exact shape", () => {
  const k = newConnectorKey();
  assert.equal(connectorKeyFromHeader(`Bearer ${k}`), k);
  assert.equal(connectorKeyFromHeader(`bearer   ${k}  `), k);
  for (const bad of [null, undefined, "", k, `Basic ${k}`, `Bearer ${k}x`, `Bearer ${k.slice(0, -1)}`, "Bearer vsw_short", `Bearer vsk_${"a".repeat(43)}`, `Bearer ${k} extra`]) {
    assert.equal(connectorKeyFromHeader(bad), null, String(bad));
  }
});

test("labels are one clean line", () => {
  assert.equal(cleanKeyLabel("  Muse\n 01 \u0000laptop "), "Muse 01 laptop");
  assert.equal(cleanKeyLabel(""), "Muse connector");
  assert.equal(cleanKeyLabel(42), "Muse connector");
  assert.equal(cleanKeyLabel("x".repeat(500)).length, 60);
});

test("every 401 case gets the same body, from one constant", () => {
  const missing = decideKeyAccess(null);
  const revoked = decideKeyAccess({ keyRevoked: true, workerStatus: "active" });
  assert.deepEqual(missing, revoked);
  assert.equal(missing.ok, false);
  if (!missing.ok) {
    assert.equal(missing.status, 401);
    assert.deepEqual({ ok: false, error: missing.error }, CONNECTOR_UNAUTHENTICATED_BODY);
  }
  // A key that is revoked and whose worker is revoked is still the 401, not a 403 that says more.
  assert.deepEqual(decideKeyAccess({ keyRevoked: true, workerStatus: "revoked" }), missing);
});

test("a live key of a revoked or missing worker is a 403; active and draining pass", () => {
  for (const s of ["revoked", null, "gone"]) {
    const d = decideKeyAccess({ keyRevoked: false, workerStatus: s });
    assert.equal(d.ok, false);
    if (!d.ok) assert.equal(d.status, 403);
  }
  assert.deepEqual(decideKeyAccess({ keyRevoked: false, workerStatus: "active" }), { ok: true });
  assert.deepEqual(decideKeyAccess({ keyRevoked: false, workerStatus: "draining" }), { ok: true });
});

test("a missing capability is a 403 that names it; tools with none always pass", () => {
  const skills = connectorTool("skills_search")!;
  const d = decideToolCapability(skills, ["ffmpeg"]);
  assert.equal(d.ok, false);
  if (!d.ok) {
    assert.equal(d.status, 403);
    assert.match(d.error, /hermes-skills/);
  }
  assert.deepEqual(decideToolCapability(skills, ["hermes-skills"]), { ok: true });
  assert.deepEqual(decideToolCapability(connectorTool("whoami")!, []), { ok: true });
});

test("hermes_answer needs no capability, so another worker's ticket is a 404 and never a 403", () => {
  assert.equal(connectorTool("hermes_answer")!.capability, null);
  assert.deepEqual(decideToolCapability(connectorTool("hermes_answer")!, []), { ok: true });
  // hermes_ask still needs it
  assert.equal(decideToolCapability(connectorTool("hermes_ask")!, []).ok, false);
});

test("scope: one running job is the default, several need a choice, none is refused", () => {
  assert.deepEqual(decideScope(undefined, [job(J1)]), { ok: true, jobId: J1 });
  assert.deepEqual(decideScope("", [job(J1)]), { ok: true, jobId: J1 });
  const none = decideScope(undefined, []);
  assert.equal(none.ok, false);
  if (!none.ok) assert.equal(none.status, 409);
  const many = decideScope(undefined, [job(J1, { taskCode: "MU-0001" }), job(J2, { runCode: "VS-0002", stage: "script" })]);
  assert.equal(many.ok, false);
  if (!many.ok) {
    assert.equal(many.status, 422);
    assert.deepEqual(many.candidates?.map((c) => c.jobId), [J1, J2]);
    assert.equal(many.candidates?.[1]?.runCode, "VS-0002");
  }
});

test("scope: a job id, an MU- code or a VS- code picks a running job of this worker", () => {
  const running = [job(J1, { taskCode: "MU-0042" }), job(J2, { runCode: "VS-0007" })];
  assert.deepEqual(decideScope(J2.toUpperCase(), running), { ok: true, jobId: J2 });
  assert.deepEqual(decideScope("mu-42", running), { ok: true, jobId: J1 });
  assert.deepEqual(decideScope(" VS-7 ", running), { ok: true, jobId: J2 });
});

test("scope: another worker's job, a job that is not running and an unknown code are the same 404", () => {
  const running = [job(J1, { taskCode: "MU-0042" })];
  const other = decideScope(J2, running);
  const code = decideScope("MU-0099", running);
  const run = decideScope("VS-0001", running);
  assert.deepEqual(other, code);
  assert.deepEqual(other, run);
  assert.equal(other.ok, false);
  if (!other.ok) assert.equal(other.status, 404);
  // Even when it is the only job running, naming a different one never falls back to it.
  assert.equal(decideScope(J2, [job(J1)]).ok, false);
});

test("scope: a VS code shared by two running jobs is ambiguous and lists them", () => {
  const d = decideScope("VS-0007", [job(J1, { runCode: "VS-0007", stage: "a" }), job(J2, { runCode: "VS-0007", stage: "b" })]);
  assert.equal(d.ok, false);
  if (!d.ok) {
    assert.equal(d.status, 422);
    assert.equal(d.candidates?.length, 2);
  }
});

test("scope: junk is a 422, not a guess", () => {
  for (const bad of [42, {}, [], "nonsense", "MU-", "../etc/passwd"]) {
    const d = decideScope(bad, [job(J1)]);
    assert.equal(d.ok, false, String(bad));
    if (!d.ok) assert.equal(d.status, 422);
  }
});

test("caps: calls per key and per worker, and body size", () => {
  assert.deepEqual(decideConnectorRate({ keyCallsLastMinute: 0, workerCallsLastHour: 0 }), { ok: true });
  const k = decideConnectorRate({ keyCallsLastMinute: CONNECTOR_LIMITS.callsPerKeyMinute, workerCallsLastHour: 0 });
  assert.equal(k.ok === false && k.status, 429);
  const w = decideConnectorRate({ keyCallsLastMinute: 0, workerCallsLastHour: CONNECTOR_LIMITS.callsPerWorkerHour });
  assert.equal(w.ok === false && w.status, 429);
  assert.deepEqual(decideBodySize(10, 10), { ok: true });
  assert.equal(decideBodySize(CONNECTOR_LIMITS.bodyBytes + 1, 0).ok, false);
  assert.equal(decideBodySize(0, CONNECTOR_LIMITS.bodyBytes + 1).ok, false);
  const big = decideBodySize(0, CONNECTOR_LIMITS.bodyBytes + 1);
  assert.equal(big.ok === false && big.status, 413);
});

test("school data is caught anywhere in the arguments", () => {
  assert.equal(connectorSchoolIssue({ question: "hello" }), null);
  assert.match(connectorSchoolIssue({ question: "see belajar.id" }) ?? "", /school data/);
  assert.match(connectorSchoolIssue({ a: { b: ["x", "akun belajar saya"] } }) ?? "", /school data/);
  assert.equal(connectorSchoolIssue(null), null);
});

test("the registry has exactly the planned tools, with no way to claim or finish a job", () => {
  assert.deepEqual([...CONNECTOR_TOOL_NAMES].sort(), ["get_artifact", "get_run", "get_task", "get_workspace", "hermes_answer", "hermes_ask", "list_artifacts", "list_tasks", "report_blocker", "report_progress", "skills_get", "skills_report_issue", "skills_search", "skills_versions", "whoami"]);
  for (const n of FORBIDDEN_TOOL_NAMES) assert.equal(connectorTool(n), undefined, n);
  for (const t of CONNECTOR_TOOLS) {
    assert.doesNotMatch(t.name, /claim|submit|complete|finish/);
    assert.equal((t.inputSchema as { type: string }).type, "object");
  }
  assert.equal(new Set(CONNECTOR_TOOL_NAMES).size, CONNECTOR_TOOLS.length);
});

test("the task parameter is added to job tools only, and split off before the per-job parsers", () => {
  const props = (name: string) => (withTaskParam(connectorTool(name)!).properties ?? {}) as Record<string, unknown>;
  assert.ok("task" in props("get_run"));
  assert.ok("task" in props("report_progress"));
  assert.ok(!("task" in props("whoami")));
  assert.ok(!("task" in props("list_tasks")));
  const s = splitTask({ task: "MU-0001", step: 1, of: 3, note: "x" });
  assert.equal(s.task, "MU-0001");
  assert.deepEqual(s.rest, { step: 1, of: 3, note: "x" });
  assert.deepEqual(splitTask("junk"), { task: undefined, rest: {} });
});

test("openapi lists every registry tool, needs the key, and names no claim or submit path", () => {
  const doc = connectorOpenApi("https://studio.example.com/") as { servers: Array<{ url: string }>; paths: Record<string, unknown>; components: { securitySchemes: Record<string, { scheme: string }> } };
  assert.equal(doc.servers[0]?.url, "https://studio.example.com");
  for (const t of CONNECTOR_TOOLS) assert.ok(`/api/connector/tools/${t.name}` in doc.paths, t.name);
  assert.ok("/api/connector/me" in doc.paths);
  assert.equal(doc.components.securitySchemes.workerKey?.scheme, "bearer");
  assert.doesNotMatch(JSON.stringify(doc), /claim_task|submit_result/);
  assert.match(JSON.stringify(doc), /openapi/);
});

test("MCP: initialize, ping, tools/list and tools/call", async () => {
  const calls: Array<[string, unknown]> = [];
  const call = async (name: string, args: unknown) => {
    calls.push([name, args]);
    return name === "get_run" ? { status: 409, body: { ok: false, error: "no task" } } : { status: 200, body: { ok: true } };
  };
  const init = (await handleConnectorMcp({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } }, call)).body as { result: { protocolVersion: string; serverInfo: { name: string } } };
  assert.equal(init.result.protocolVersion, "2025-03-26");
  assert.equal(init.result.serverInfo.name, "venstudio-connector");
  assert.deepEqual((await handleConnectorMcp({ jsonrpc: "2.0", id: 2, method: "ping" }, call)).body, { jsonrpc: "2.0", id: 2, result: {} });
  const list = (await handleConnectorMcp({ jsonrpc: "2.0", id: 3, method: "tools/list" }, call)).body as { result: { tools: Array<{ name: string }> } };
  assert.deepEqual(list.result.tools.map((t) => t.name), CONNECTOR_TOOLS.map((t) => t.name));
  assert.equal(connectorToolList().length, CONNECTOR_TOOLS.length);
  const ok = (await handleConnectorMcp({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "whoami", arguments: {} } }, call)).body as { result: { isError?: boolean } };
  assert.equal(ok.result.isError, undefined);
  const bad = (await handleConnectorMcp({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "get_run" } }, call)).body as { result: { isError?: boolean } };
  assert.equal(bad.result.isError, true);
  const claim = (await handleConnectorMcp({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "claim_task" } }, call)).body as { error: { code: number } };
  assert.equal(claim.error.code, -32602);
  assert.deepEqual(calls.map((c) => c[0]), ["whoami", "get_run"]);
});

test("MCP: notifications, batches, unknown methods and bad bodies", async () => {
  const call = async () => ({ status: 200, body: {} });
  assert.deepEqual(await handleConnectorMcp({ jsonrpc: "2.0", method: "notifications/initialized" }, call), { status: 202, body: null });
  const batch = await handleConnectorMcp([{ jsonrpc: "2.0", id: 1, method: "ping" }, { jsonrpc: "2.0", method: "notifications/x" }], call);
  assert.equal((batch.body as unknown[]).length, 1);
  assert.equal((await handleConnectorMcp([], call)).status, 400);
  assert.equal((await handleConnectorMcp(Array.from({ length: 21 }, (_, i) => ({ jsonrpc: "2.0", id: i + 1, method: "ping" })), call)).status, 400);
  const unknown = (await handleConnectorMcp({ jsonrpc: "2.0", id: 9, method: "nope" }, call)).body as { error: { code: number } };
  assert.equal(unknown.error.code, -32601);
  const invalid = (await handleConnectorMcp({ nope: true }, call)).body as { error: { code: number } };
  assert.equal(invalid.error.code, -32600);
  assert.equal(parseConnectorBody("{").ok, false);
  assert.deepEqual(parseConnectorBody('{"a":1}'), { ok: true, payload: { a: 1 } });
});

// ---------------------------------------------------------------------------------------------------------------
// Access tiers

const own = (id: string, running: boolean, extra: Partial<OwnedJob> = {}): OwnedJob => ({ id, taskCode: null, runCode: null, type: "agent-task", stage: null, status: running ? "running" : "succeeded", running, ...extra });

test("tiers: every tool is in exactly the tier the design says", () => {
  const tier = (n: string) => connectorTool(n)!.access;
  for (const n of ["whoami", "list_tasks"]) assert.equal(tier(n), "always", n);
  for (const n of ["get_task", "get_run", "list_artifacts", "get_artifact", "get_workspace", "skills_search", "skills_get", "skills_versions", "hermes_answer"]) assert.equal(tier(n), "owned", n);
  for (const n of ["report_progress", "report_blocker", "skills_report_issue", "hermes_ask"]) assert.equal(tier(n), "task", n);
  // Every tool that changes something is tier 3; nothing that writes is readable without a task.
  for (const t of CONNECTOR_TOOLS) if (t.write) assert.equal(t.access, "task", t.name);
  // Only hermes_ask has the read-only fallback, and hermes_answer needs no task parameter (it reads this worker's tickets).
  assert.deepEqual(CONNECTOR_TOOLS.filter((t) => t.readOnlyOutsideTask).map((t) => t.name), ["hermes_ask"]);
  assert.equal(connectorTool("hermes_answer")!.takesTask, false);
  assert.ok(!("task" in (withTaskParam(connectorTool("hermes_answer")!).properties as Record<string, unknown>)));
  assert.ok("task" in (withTaskParam(connectorTool("skills_search")!).properties as Record<string, unknown>));
});

test("tiers: tools/list and openapi say the tier of each tool", () => {
  const byName = new Map(connectorToolList().map((t) => [t.name, t.description]));
  assert.match(byName.get("whoami")!, /^\[Tier 1, any time\]/);
  assert.match(byName.get("get_run")!, /^\[Tier 1, read only/);
  assert.match(byName.get("report_progress")!, /^\[Tier 3/);
  assert.match(byName.get("hermes_ask")!, /Tier 2 read-only question without one/);
  assert.equal(toolDescription(connectorTool("get_run")!), byName.get("get_run"));
  const doc = connectorOpenApi("https://x.example") as { paths: Record<string, { post?: { description: string } }> };
  assert.match(doc.paths["/api/connector/tools/report_blocker"]!.post!.description, /^\[Tier 3/);
});

test("tiers: whoami reports which tools work with and without a running task", () => {
  const idle = accessModel(0) as { availableNow: string[]; needRunningTask: string[]; readOnlyAskOutsideTask: string[]; why: string };
  assert.ok(idle.availableNow.includes("get_run") && idle.availableNow.includes("hermes_ask"));
  assert.ok(!idle.availableNow.includes("report_progress"));
  assert.deepEqual(idle.needRunningTask.sort(), ["report_blocker", "report_progress", "skills_report_issue"]);
  assert.deepEqual(idle.readOnlyAskOutsideTask, ["hermes_ask"]);
  assert.match(idle.why, /runs no task/);
  const busy = accessModel(1) as { availableNow: string[] };
  assert.equal(busy.availableNow.length, CONNECTOR_TOOLS.length);
});

test("owned scope: with nothing running the latest own job is the default", () => {
  const jobs = [own(J1, false, { taskCode: "MU-0001" }), own(J2, false)];
  assert.deepEqual(decideOwnedScope(undefined, jobs), { ok: true, jobId: J1, running: false, how: "latest" });
  const none = decideOwnedScope("", []);
  assert.equal(none.ok === false && none.status, 404);
});

test("owned scope: one running job is the default; several ask for a choice", () => {
  assert.deepEqual(decideOwnedScope(undefined, [own(J1, true), own(J2, false)]), { ok: true, jobId: J1, running: true, how: "running" });
  const many = decideOwnedScope(undefined, [own(J1, true), own(J2, true)]);
  assert.equal(many.ok === false && many.status, 422);
});

test("owned scope: a finished job of this worker can be named by id, MU- code or VS- code", () => {
  const jobs = [own(J1, false, { taskCode: "MU-0042" }), own(J2, false, { runCode: "VS-0007" })];
  assert.deepEqual(decideOwnedScope(J2, jobs), { ok: true, jobId: J2, running: false, how: "named" });
  assert.deepEqual(decideOwnedScope("mu-42", jobs), { ok: true, jobId: J1, running: false, how: "named" });
  assert.deepEqual(decideOwnedScope("VS-7", jobs), { ok: true, jobId: J2, running: false, how: "named" });
});

test("owned scope: a running job wins over a finished one of the same run; two running are ambiguous", () => {
  const J3 = "33333333-3333-4333-8333-333333333333";
  assert.deepEqual(decideOwnedScope("VS-0007", [own(J1, false, { runCode: "VS-0007" }), own(J2, true, { runCode: "VS-0007" })]), { ok: true, jobId: J2, running: true, how: "named" });
  assert.equal(decideOwnedScope("VS-0007", [own(J1, false, { runCode: "VS-0007" }), own(J3, false, { runCode: "VS-0007" })]).ok, true);
  const amb = decideOwnedScope("VS-0007", [own(J1, true, { runCode: "VS-0007" }), own(J2, true, { runCode: "VS-0007" })]);
  assert.equal(amb.ok === false && amb.status, 422);
});

test("owned scope: another worker's job, a run this worker never touched and unknown codes are the same 404", () => {
  // The list holds only this worker's jobs, so J2 (another worker's) and VS-0099 (a run it never ran) are simply absent.
  const jobs = [own(J1, false, { taskCode: "MU-0042", runCode: "VS-0001" })];
  const other = decideOwnedScope(J2, jobs);
  const run = decideOwnedScope("VS-0099", jobs);
  const code = decideOwnedScope("MU-0099", jobs);
  assert.deepEqual(other, run);
  assert.deepEqual(other, code);
  assert.equal(other.ok === false && other.status, 404);
  // Even with a latest job available, naming something else never falls back to it.
  assert.equal(decideOwnedScope(J2, jobs).ok, false);
  const junk = decideOwnedScope("../etc/passwd", jobs);
  assert.equal(junk.ok === false && junk.status, 422);
  assert.equal(decideOwnedScope(42, jobs).ok, false);
  assert.deepEqual(CONNECTOR_RECENT_JOBS, { days: 30, jobs: 50 });
});

test("tier 3: with no running task a write is still the 409, and the message names the tool", () => {
  for (const n of ["report_progress", "report_blocker", "skills_report_issue"]) {
    const d = decideScope(undefined, []);
    assert.equal(d.ok === false && d.status, 409, n);
    assert.match(needsRunningTaskMessage(n), new RegExp(`^${n} changes something`));
  }
  // An owned read of a finished job does not make it a running one: decideScope still refuses it.
  assert.equal(decideScope(J1, []).ok, false);
});

test("a revoked key gets the one fixed 401 whatever the tool is, Tier 1 included", () => {
  const revoked = decideKeyAccess({ keyRevoked: true, workerStatus: "active" });
  assert.ok(!revoked.ok && revoked.status === 401);
  // Authentication does not look at the tool: the decision has no tool input, so every tool of the registry gets it.
  for (const t of CONNECTOR_TOOLS) assert.deepEqual(decideKeyAccess({ keyRevoked: true, workerStatus: "active" }), revoked, t.name);
  assert.ok(CONNECTOR_TOOLS.some((t) => t.access === "owned") && CONNECTOR_TOOLS.some((t) => t.name === "whoami"));
});

test("hermes_ask description and OpenAPI list the failure codes, the limits and the 60 s wait", () => {
  const d = toolDescription(connectorTool("hermes_ask")!);
  for (const c of ["read_only_violation", "cross_worker_denied", "sensitive_denied", "rate_limited", "timeout", "length"]) assert.match(d, new RegExp(c), c);
  assert.match(d, /20 per key per hour and 100 per day/);
  assert.match(d, /2000 characters/);
  assert.match(d, /60 seconds/);
  const doc = JSON.stringify(connectorOpenApi("https://x.example"));
  for (const c of ["cross_worker_denied", "rate_limited", "timeout"]) assert.match(doc, new RegExp(c), c);
});

test("whoami reports the read-only ask numbers", () => {
  const m = accessModel(0) as { readOnlyAsk: Record<string, number> };
  assert.deepEqual(m.readOnlyAsk, { questionChars: 2000, perKeyHour: 20, perKeyDay: 100, waitSec: 60, answerChars: 4000 });
});

test("MCP: a refusal is an isError result with the same code as the REST body", async () => {
  const body = { ok: false, code: "cross_worker_denied", error: "no" };
  const out = (await handleConnectorMcp({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "hermes_ask", arguments: { question: "x" } } }, async () => ({ status: 403, body }))).body as { result: { isError?: boolean; content: Array<{ text: string }> } };
  assert.equal(out.result.isError, true);
  assert.deepEqual(JSON.parse(out.result.content[0]!.text), body);
});
