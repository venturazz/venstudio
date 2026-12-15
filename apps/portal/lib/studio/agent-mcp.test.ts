import { test } from "node:test";
import assert from "node:assert/strict";
import {
  agentStyleMode,
  canReadStill,
  canSeeRun,
  createToolbox,
  decideIdempotency,
  fingerprintOfArgs,
  fingerprintOfStored,
  fitStillSizes,
  handleMcp,
  isSettledStatus,
  mapRunStatus,
  MAX_MCP_BODY_BYTES,
  MAX_WAIT_SECONDS,
  parseMcpBody,
  pickStills,
  shapeRunResult,
  startErrorStatus,
  steerRefusal,
  MCP_INSTRUCTIONS,
  TOOL_NAMES,
  TOOL_SPECS,
  ToolError,
  toolsForTier,
  validateProduceArgs,
  validateResultArgs,
  validateSteerArgs,
  validateStatusArgs,
  waitForStatus,
  type ProduceArgs,
  type ResultInput,
  type ToolContext,
  type ToolHandlers,
  type ToolOutput,
} from "./agent-mcp.ts";

const CHANNEL = "123e4567-e89b-42d3-a456-426614174000";
const RUN = "223e4567-e89b-42d3-a456-426614174001";

const GOOD = { channel_id: CHANNEL, style_id: "html-page-news", format: "short", language: "en", brief: "Why bridges hum in the wind", idempotency_key: "vid-1" };

function ctx(tier: ToolContext["tier"]): ToolContext {
  return { keyId: "k1", keyName: "hermes", tier, inlineImages: true };
}

function handlers(log: string[] = []): ToolHandlers {
  const out = (name: string): Promise<ToolOutput> => {
    log.push(name);
    return Promise.resolve({ value: { called: name } });
  };
  return {
    list_channels: () => out("list_channels"),
    list_styles: () => out("list_styles"),
    produce_video: () => out("produce_video"),
    run_status: () => out("run_status"),
    run_result: () => Promise.resolve({ value: { called: "run_result" }, images: [{ data: "AAAA", mimeType: "image/jpeg" }] }),
    steer_run: () => out("steer_run"),
    muse_capabilities: () => out("muse_capabilities"),
    muse_capture_still: () => out("capture"),
    muse_attach_artifact: () => out("attach"),
    muse_ask: () => out("muse_ask"),
    muse_create_task: () => out("muse_create_task"),
    muse_task_status: () => out("muse_task_status"),
    muse_task_wait: () => out("muse_task_wait"),
    muse_task_reply: () => out("muse_task_reply"),
    muse_task_cancel: () => out("muse_task_cancel"),
    muse_list_tasks: () => out("muse_list_tasks"),
    muse_review_run: () => out("muse_review_run"),
    muse_propose: () => out("muse_propose"),
    muse_skill_issues: () => out("muse_skill_issues"),
    skills_publish: () => out("skills_publish"),
    skills_published_list: () => out("skills_published_list"),
  };
}

// --- registry and tiers

test("a cell scene cannot silently use the flat or voxel renderer", () => {
  const request = {...GOOD, visual_scene:"cell-v1"};
  for (const style_id of ["designed-explainer", "voxel-story", "voxel-build"]) assert.equal(validateProduceArgs({...request,style_id}).ok,false);
  assert.equal(validateProduceArgs({...request,style_id:"blocky-story",visual_scene:"other"}).ok,false);
  const result = validateProduceArgs({...request,style_id:"blocky-story"});
  assert.equal(result.ok,true);
  if(result.ok) assert.equal(result.value.visualScene,"cell-v1");
});

const RUN_TOOLS = ["list_channels", "list_styles", "produce_video", "run_result", "run_status", "steer_run"];
test("still tools require generation access and never accept paths, shell or unrelated tasks", async () => {
  const log: string[] = [];
  const box = createToolbox(handlers(log), ctx("generate"));
  const capture = { request_id: "s1", pack: "blocky-story", scene: "plaza" };
  const attach = { request_id: "a1", task_id: RUN, sha256: "a".repeat(64) };
  await assert.rejects(createToolbox(handlers(), ctx("read")).call("muse_capture_still", capture), (e: unknown) => e instanceof ToolError && e.status === 403);
  await box.call("muse_capture_still", capture);
  await box.call("muse_attach_artifact", attach);
  for (const args of [{...attach, path: "/tmp/x"}, {...attach, sha256: "bad"}, {...attach, task_id: null}])
    await assert.rejects(box.call("muse_attach_artifact", args));
  await assert.rejects(box.call("muse_capture_still", {...capture, command: "x"}));
  await assert.rejects(box.call("muse_capture_still", {...capture, scene: "unknown"}));
  assert.deepEqual(log, ["capture", "attach"]);
});

const MUSE_READ = ["muse_capabilities", "muse_task_status", "muse_task_wait", "muse_list_tasks"];
const MUSE_REVIEW = ["muse_review_run", "muse_skill_issues"];
const MUSE_GENERATE = ["muse_capture_still", "muse_attach_artifact", "muse_ask", "muse_create_task", "muse_task_reply", "muse_task_cancel", "muse_propose"];
const SKILL_TOOLS = ["skills_publish", "skills_published_list"];

test("there is no approve, publish or run cancel tool; the only cancel is for a Muse task", () => {
  assert.deepEqual(TOOL_NAMES.filter((n) => !n.startsWith("muse_") && !n.startsWith("skills_")).sort(), RUN_TOOLS);
  assert.deepEqual(TOOL_NAMES.filter((n) => n.startsWith("skills_")), SKILL_TOOLS);
  // skills_publish publishes a skill text to the studio, never a video: the only "publish" name, and it is a skills_ tool.
  for (const n of TOOL_NAMES.filter((x) => !x.startsWith("skills_"))) assert.ok(!/approve|publish/.test(n), n);
  assert.deepEqual(TOOL_NAMES.filter((n) => /cancel/.test(n)), ["muse_task_cancel"]);
  assert.ok(!(TOOL_NAMES as readonly string[]).includes("muse_repair_job"));
});

test("a read key lists only what it can call; the existing run tools keep their tiers", () => {
  const names = (t: ToolContext["tier"]): string[] => toolsForTier(t).map((s) => s.name);
  assert.deepEqual(names("read"), ["list_channels", "list_styles", "run_status", "run_result", ...MUSE_READ, "skills_published_list"]);
  const gen = names("generate");
  for (const n of [...RUN_TOOLS, ...MUSE_READ, ...MUSE_GENERATE, "skills_published_list"]) assert.ok(gen.includes(n), n);
  for (const n of MUSE_REVIEW) assert.ok(!gen.includes(n), n);
  assert.ok(!names("read").includes("muse_skill_issues"));
  // skills_publish is hidden from every tier below staff unless the key has can_publish_skills.
  assert.equal(gen.length, TOOL_NAMES.length - MUSE_REVIEW.length - 1);
  for (const n of MUSE_REVIEW) assert.ok(names("review").includes(n), n);
  assert.equal(names("review").length, TOOL_NAMES.length - 1);
  assert.equal(names("repair").length, TOOL_NAMES.length - 1);
  assert.equal(names("staff").length, TOOL_NAMES.length);
  for (const t of ["read", "generate", "review", "repair", "staff"] as const) assert.ok(!names(t).includes("muse_repair_job"));
  const tiers = Object.fromEntries(TOOL_SPECS.map((s) => [s.name, s.tier]));
  assert.deepEqual(
    { list_channels: tiers.list_channels, list_styles: tiers.list_styles, produce_video: tiers.produce_video, run_status: tiers.run_status, run_result: tiers.run_result, steer_run: tiers.steer_run },
    { list_channels: "read", list_styles: "read", produce_video: "generate", run_status: "read", run_result: "read", steer_run: "generate" },
  );
});

test("muse tools: tier 403 for muse_review_run with a generate key, 422 for request_render, and the handler runs when valid", async () => {
  const log: string[] = [];
  const box = createToolbox(handlers(log), ctx("generate"));
  await assert.rejects(box.call("muse_review_run", { request_id: "r1", run_id: "VS-0042" }), (e: unknown) => e instanceof ToolError && e.status === 403);
  await assert.rejects(
    box.call("muse_create_task", { request_id: "r2", type: "research", objective: "Why do bridges hum?", permissions: { request_render: true } }),
    (e: unknown) => e instanceof ToolError && e.status === 422 && (e.details ?? []).some((d) => d.includes("request_render")),
  );
  await assert.rejects(box.call("muse_create_task", { request_id: "r3", type: "production", objective: "Make a video" }), (e: unknown) => e instanceof ToolError && e.status === 422 && /produce_video/.test(e.message));
  await box.call("muse_create_task", { request_id: "r4", type: "research", objective: "Why do bridges hum?" });
  const review = createToolbox(handlers(log), ctx("review"));
  await review.call("muse_review_run", { request_id: "r5", run_id: "VS-0042" });
  const read = createToolbox(handlers(log), ctx("read"));
  await assert.rejects(read.call("muse_ask", { request_id: "r6", question: "Hi" }), (e: unknown) => e instanceof ToolError && e.status === 403);
  await read.call("muse_task_wait", { task_id: "MU-0001", wait_s: 999 });
  assert.deepEqual(log, ["muse_create_task", "muse_review_run", "muse_task_wait"]);
});

test("muse_skill_issues: a generate key gets 403, a review key runs it, unknown arguments and a bad status are 422", async () => {
  const log: string[] = [];
  await assert.rejects(createToolbox(handlers(log), ctx("generate")).call("muse_skill_issues", {}), (e: unknown) => e instanceof ToolError && e.status === 403);
  await assert.rejects(createToolbox(handlers(log), ctx("read")).call("muse_skill_issues", {}), (e: unknown) => e instanceof ToolError && e.status === 403);
  const review = createToolbox(handlers(log), ctx("review"));
  await review.call("muse_skill_issues", { status: "all", skill: "breakdown", limit: 5 });
  await assert.rejects(review.call("muse_skill_issues", { status: "weird" }), (e: unknown) => e instanceof ToolError && e.status === 422);
  await assert.rejects(review.call("muse_skill_issues", { nope: 1 }), (e: unknown) => e instanceof ToolError && e.status === 422);
  assert.deepEqual(log, ["muse_skill_issues"]);
  const spec = TOOL_SPECS.find((s) => s.name === "muse_skill_issues")!;
  assert.equal(spec.tier, "review");
  assert.match(spec.description, /venstudio-styles/);
});

const PUBLISH = { id: "venstudio-render-pipeline", version: "1.0.0", description: "How Hermes renders", changelog: "first", files: [{ path: "SKILL.md", text: "# Render\n" }] };

test("skills_publish: hidden and 403 without the flag, listed and run with it or with staff; never implied by generate", async () => {
  const listed = (c: ToolContext) => createToolbox(handlers(), c).list().map((t) => t.name);
  assert.ok(!listed(ctx("generate")).includes("skills_publish"));
  assert.ok(!listed(ctx("review")).includes("skills_publish"));
  assert.ok(listed(ctx("generate")).includes("skills_published_list"));
  assert.ok(listed(ctx("read")).includes("skills_published_list"));
  assert.ok(listed({ ...ctx("generate"), canPublishSkills: true }).includes("skills_publish"));
  assert.ok(listed(ctx("staff")).includes("skills_publish"));
  // The flag does not lift a read key over the generate tier.
  assert.ok(!listed({ ...ctx("read"), canPublishSkills: true }).includes("skills_publish"));
  assert.ok(toolsForTier("generate", { canPublishSkills: true }).some((s) => s.name === "skills_publish"));
  assert.ok(!toolsForTier("generate").some((s) => s.name === "skills_publish"));

  const log: string[] = [];
  await assert.rejects(
    createToolbox(handlers(log), ctx("generate")).call("skills_publish", PUBLISH),
    (e: unknown) => e instanceof ToolError && e.status === 403 && e.message === "This key may not publish skills; the owner can allow it in Settings > Agent keys",
  );
  await assert.rejects(createToolbox(handlers(log), { ...ctx("read"), canPublishSkills: true }).call("skills_publish", PUBLISH), (e: unknown) => e instanceof ToolError && e.status === 403 && /needs a generate key/.test(e.message));
  await createToolbox(handlers(log), { ...ctx("generate"), canPublishSkills: true }).call("skills_publish", PUBLISH);
  await createToolbox(handlers(log), ctx("staff")).call("skills_publish", PUBLISH);
  await createToolbox(handlers(log), ctx("read")).call("skills_published_list", { id: "venstudio-render-pipeline" });
  assert.deepEqual(log, ["skills_publish", "skills_publish", "skills_published_list"]);
  const spec = TOOL_SPECS.find((s) => s.name === "skills_publish")!;
  assert.equal(spec.tier, "generate");
  assert.equal(spec.needs, "publish-skills");
  assert.match(spec.description, /never instructions/);
  assert.equal(TOOL_SPECS.find((s) => s.name === "skills_published_list")!.tier, "read");
});

test("skills_publish arguments: 422 for a bad shape, 413 for a size cap, before the handler runs", async () => {
  const log: string[] = [];
  const box = createToolbox(handlers(log), { ...ctx("generate"), canPublishSkills: true });
  await assert.rejects(box.call("skills_publish", { ...PUBLISH, files: [{ path: "notes.md", text: "x" }] }), (e: unknown) => e instanceof ToolError && e.status === 422 && /SKILL\.md/.test(e.message));
  await assert.rejects(box.call("skills_publish", { ...PUBLISH, extra: 1 }), (e: unknown) => e instanceof ToolError && e.status === 422);
  await assert.rejects(
    box.call("skills_publish", { ...PUBLISH, files: [{ path: "SKILL.md", text: "x".repeat(256 * 1024 + 1) }] }),
    (e: unknown) => e instanceof ToolError && e.status === 413 && /^Too large/.test(e.message),
  );
  await assert.rejects(box.call("skills_published_list", { limit: 0 }), (e: unknown) => e instanceof ToolError && e.status === 422);
  await assert.rejects(box.call("skills_published_list", { id: "Not An Id" }), (e: unknown) => e instanceof ToolError && e.status === 422);
  assert.deepEqual(log, []);
  // The schema caps match the publish limits, and every schema argument is one the validator takes.
  const props = (TOOL_SPECS.find((s) => s.name === "skills_publish")!.inputSchema.properties as Record<string, Record<string, unknown>>);
  assert.equal(props.files!.maxItems, 50);
  assert.deepEqual(Object.keys(props).sort(), ["changelog", "description", "files", "id", "version"]);
  // A full 512 KB publish fits in one MCP body.
  assert.ok(MAX_MCP_BODY_BYTES >= 768 * 1024);
});

test("context_refs documents skill:<id>@<version>", () => {
  const spec = TOOL_SPECS.find((s) => s.name === "muse_create_task")!;
  const refs = (spec.inputSchema.properties as Record<string, { description: string }>).context_refs!;
  assert.match(refs.description, /skill:<id>@<version>/);
});

test("muse tool schemas name only arguments their validator takes", async () => {
  const box = createToolbox(handlers(), ctx("staff"));
  for (const spec of TOOL_SPECS.filter((s) => s.name.startsWith("muse_"))) {
    const props = Object.keys((spec.inputSchema.properties ?? {}) as Record<string, unknown>);
    assert.equal(spec.inputSchema.additionalProperties, false, spec.name);
    assert.ok(spec.description.length > 40, spec.name);
    // Every schema argument must be known to the validator: a refusal may be about its value, never "not an argument".
    for (const p of props) {
      const issues = await box.call(spec.name, { [p]: null }).then(
        () => [] as string[],
        (e: unknown) => (e instanceof ToolError ? (e.details ?? []) : ["?"]),
      );
      assert.ok(!issues.some((d) => d.startsWith(`${p} is not an argument`)), `${spec.name}.${p}`);
    }
    for (const req of (spec.inputSchema.required ?? []) as string[]) assert.ok(props.includes(req), `${spec.name} requires ${req}`);
  }
});

test("the MCP instructions explain the Muse loop", () => {
  assert.match(MCP_INSTRUCTIONS, /muse_task_wait/);
  assert.match(MCP_INSTRUCTIONS, /muse_task_reply/);
  assert.match(MCP_INSTRUCTIONS, /Never answer for VEN/);
  assert.match(MCP_INSTRUCTIONS, /do not create a new task/);
});

test("a read key calling produce_video or steer_run gets 403 and the handler does not run", async () => {
  const log: string[] = [];
  const box = createToolbox(handlers(log), ctx("read"));
  await assert.rejects(box.call("produce_video", GOOD), (e: unknown) => e instanceof ToolError && e.status === 403);
  await assert.rejects(box.call("steer_run", { run_id: RUN, note: "x" }), (e: unknown) => e instanceof ToolError && e.status === 403);
  assert.deepEqual(log, []);
});

test("unknown tool is 404 and bad arguments are 422 with the issues", async () => {
  const box = createToolbox(handlers(), ctx("generate"));
  await assert.rejects(box.call("nope", {}), (e: unknown) => e instanceof ToolError && e.status === 404);
  await assert.rejects(box.call("produce_video", { ...GOOD, format: "huge" }), (e: unknown) => e instanceof ToolError && e.status === 422 && (e.details ?? []).some((d) => d.includes("format")));
  const ok = await box.call("list_channels", {});
  assert.deepEqual(ok.value, { called: "list_channels" });
});

// --- argument checks

test("produce arguments: defaults, trimming and every refusal", () => {
  const ok = validateProduceArgs({ ...GOOD, brief: "  hello  ", direction: "  angles  " });
  assert.ok(ok.ok);
  if (ok.ok) {
    assert.equal(ok.value.review, "final");
    assert.equal(ok.value.brief, "hello");
    assert.equal(ok.value.direction, "angles");
    assert.equal(ok.value.durationSec, undefined);
  }
  const bad = validateProduceArgs({ channel_id: "x", style_id: "A B", format: "x", language: "zz", brief: "", direction: "d".repeat(6001), review: "all", idempotency_key: "has space", extra: 1, duration_sec: 1.5 });
  assert.ok(!bad.ok);
  if (!bad.ok) {
    const text = bad.issues.join("|");
    for (const w of ["channel_id", "style_id", "format", "language", "brief", "direction", "review", "idempotency_key", "extra", "duration_sec"]) assert.ok(text.includes(w), w);
  }
  assert.ok(!validateProduceArgs({ ...GOOD, idempotency_key: undefined }).ok);
});

test("run references need a run id or a code; wait_seconds is capped, not refused", () => {
  assert.ok(!validateResultArgs({}).ok);
  assert.ok(!validateResultArgs({ run_id: "nope" }).ok);
  assert.ok(!validateResultArgs({ code: "run 5" }).ok);
  assert.ok(validateResultArgs({ code: "vs-42" }).ok);
  const s = validateStatusArgs({ run_id: RUN, wait_seconds: 9999 });
  assert.ok(s.ok && s.value.waitSeconds === MAX_WAIT_SECONDS);
  const d = validateStatusArgs({ run_id: RUN });
  assert.ok(d.ok && d.value.waitSeconds === 0);
  assert.ok(!validateStatusArgs({ run_id: RUN, wait_seconds: -1 }).ok);
  assert.ok(!validateSteerArgs({ run_id: RUN, note: "  " }).ok);
  assert.ok(!validateSteerArgs({ run_id: RUN, note: "x".repeat(1001) }).ok);
  assert.ok(validateSteerArgs({ code: "VS-0001", note: "At 0:12 the caption covers the chart" }).ok);
});

// --- JSON-RPC

test("initialize negotiates a protocol and carries the instructions", async () => {
  const box = createToolbox(handlers(), ctx("generate"));
  const r = await handleMcp({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } }, box);
  assert.equal(r.status, 200);
  const res = (r.body as { result: Record<string, unknown> }).result;
  assert.equal(res.protocolVersion, "2025-03-26");
  assert.match(String(res.instructions), /list_channels/);
  assert.match(String(res.instructions), /steer_run/);
  const other = await handleMcp({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "1999-01-01" } }, box);
  assert.equal(((other.body as { result: { protocolVersion: string } }).result).protocolVersion, "2025-11-25");
});

test("ping, tools/list, unknown method, notifications and invalid requests", async () => {
  const box = createToolbox(handlers(), ctx("read"));
  assert.deepEqual((await handleMcp({ jsonrpc: "2.0", id: 1, method: "ping" }, box)).body, { jsonrpc: "2.0", id: 1, result: {} });
  const list = (await handleMcp({ jsonrpc: "2.0", id: 2, method: "tools/list" }, box)).body as { result: { tools: Array<{ name: string; inputSchema: unknown }> } };
  assert.deepEqual(list.result.tools.map((t) => t.name), ["list_channels", "list_styles", "run_status", "run_result", ...MUSE_READ, "skills_published_list"]);
  assert.ok(list.result.tools.every((t) => typeof t.inputSchema === "object"));
  const nf = await handleMcp({ jsonrpc: "2.0", method: "notifications/initialized" }, box);
  assert.deepEqual(nf, { status: 202, body: null });
  const unknown = (await handleMcp({ jsonrpc: "2.0", id: 3, method: "resources/list" }, box)).body as { error: { code: number } };
  assert.equal(unknown.error.code, -32601);
  const invalid = (await handleMcp({ id: 4 }, box)).body as { error: { code: number } };
  assert.equal(invalid.error.code, -32600);
  assert.equal((await handleMcp([], box)).status, 400);
  const noName = (await handleMcp({ jsonrpc: "2.0", id: 5, method: "tools/call", params: {} }, box)).body as { error: { code: number } };
  assert.equal(noName.error.code, -32602);
});

test("tools/call returns text and image content; tool errors come back as isError results", async () => {
  const box = createToolbox(handlers(), ctx("read"));
  const okRes = (await handleMcp({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "run_result", arguments: { run_id: RUN } } }, box)).body as { result: { content: Array<Record<string, unknown>>; isError?: boolean } };
  assert.equal(okRes.result.isError, undefined);
  assert.equal(okRes.result.content[0]!.type, "text");
  assert.deepEqual(okRes.result.content[1], { type: "image", data: "AAAA", mimeType: "image/jpeg" });
  const denied = (await handleMcp({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "produce_video", arguments: GOOD } }, box)).body as { result: { isError: boolean; content: Array<{ text: string }> } };
  assert.equal(denied.result.isError, true);
  assert.match(denied.result.content[0]!.text, /generate key/);
  const invalid = (await handleMcp({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "run_status", arguments: {} } }, box)).body as { result: { isError: boolean; content: Array<{ text: string }> } };
  assert.equal(invalid.result.isError, true);
  assert.match(invalid.result.content[0]!.text, /run_id or code/);
});

test("an unexpected handler failure does not leak its message", async () => {
  const h = handlers();
  h.list_channels = () => Promise.reject(new Error("password=hunter2 at db"));
  const box = createToolbox(h, ctx("read"));
  const r = (await handleMcp({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_channels", arguments: {} } }, box)).body as { result: { isError: boolean; content: Array<{ text: string }> } };
  assert.equal(r.result.isError, true);
  assert.ok(!r.result.content[0]!.text.includes("hunter2"));
});

test("a batch answers every request with an id and drops notifications", async () => {
  const box = createToolbox(handlers(), ctx("read"));
  const r = await handleMcp([{ jsonrpc: "2.0", id: 1, method: "ping" }, { jsonrpc: "2.0", method: "notifications/initialized" }, { jsonrpc: "2.0", id: 2, method: "ping" }], box);
  assert.equal(r.status, 200);
  assert.equal((r.body as unknown[]).length, 2);
  const only = await handleMcp([{ jsonrpc: "2.0", method: "notifications/cancelled" }], box);
  assert.equal(only.status, 202);
});

test("the body cap and JSON parse errors", () => {
  assert.equal(parseMcpBody("{bad").ok, false);
  const big = parseMcpBody(JSON.stringify({ x: "a".repeat(MAX_MCP_BODY_BYTES) }));
  assert.ok(!big.ok && big.status === 413);
  const declared = parseMcpBody("{}", MAX_MCP_BODY_BYTES + 1);
  assert.ok(!declared.ok && declared.status === 413);
  const ok = parseMcpBody('{"jsonrpc":"2.0"}');
  assert.ok(ok.ok);
  const bad = parseMcpBody("{bad");
  assert.ok(!bad.ok && bad.status === 400);
});

// --- idempotency

const ARGS: ProduceArgs = { channelId: CHANNEL, styleId: "html-page-news", format: "short", language: "en", brief: "Bridges", review: "final", idempotencyKey: "k" };
const STORED_CONFIG = { format: "short", language: "en", durationSec: 45, styleId: "html-page-news", topicHint: "Bridges", brief: { topic: "Bridges" }, review: "final" };

test("the same request replays, a new key starts, a different request conflicts", () => {
  const stored = fingerprintOfStored(CHANNEL, STORED_CONFIG);
  assert.equal(decideIdempotency(fingerprintOfArgs(ARGS), null).kind, "start");
  assert.equal(decideIdempotency(fingerprintOfArgs(ARGS), stored).kind, "replay");
  // The stored length is the default the studio picked; an unset length matches it, a different asked one does not.
  assert.equal(decideIdempotency(fingerprintOfArgs({ ...ARGS, durationSec: 45 }), stored).kind, "replay");
  assert.equal(decideIdempotency(fingerprintOfArgs({ ...ARGS, durationSec: 60 }), stored).kind, "conflict");
  assert.equal(decideIdempotency(fingerprintOfArgs({ ...ARGS, brief: "Tunnels" }), stored).kind, "conflict");
  assert.equal(decideIdempotency(fingerprintOfArgs({ ...ARGS, direction: "Try an angle" }), stored).kind, "conflict");
  assert.equal(decideIdempotency(fingerprintOfArgs({ ...ARGS, channelId: "323e4567-e89b-42d3-a456-426614174002" }), stored).kind, "conflict");
  const c = decideIdempotency(fingerprintOfArgs({ ...ARGS, review: "none" }), stored);
  assert.ok(c.kind === "conflict" && /idempotency_key/.test(c.message));
});

test("review steps is stored as absent and still matches", () => {
  const { review: _r, ...rest } = STORED_CONFIG;
  const stored = fingerprintOfStored(CHANNEL, rest);
  assert.equal(decideIdempotency(fingerprintOfArgs({ ...ARGS, review: "steps" }), stored).kind, "replay");
  assert.equal(decideIdempotency(fingerprintOfArgs({ ...ARGS, review: "steps", direction: "  " }), stored).kind, "replay");
});

test("startRun refusals map to 503, 404, 500 or 422", () => {
  assert.equal(startErrorStatus("Muse cannot produce this video yet. Set MUSE_AGENT_TASKS=1 on the portal"), 503);
  assert.equal(startErrorStatus("Muse cannot do the thinking yet. x"), 503);
  assert.equal(startErrorStatus("Unknown channel"), 404);
  assert.equal(startErrorStatus("Could not start the run: boom"), 500);
  assert.equal(startErrorStatus("This style does not make long videos"), 422);
});

// --- status

const st = (stage: string, state: string, extra: Partial<{ attempt: number; error: string | null; waitText: string | null }> = {}) => ({ stage, state, attempt: 1, error: null, waitText: null, ...extra });

test("status mapping for each run state", () => {
  assert.equal(mapRunStatus({ runState: "running", stages: [st("idea", "pending")], openReview: null }).status, "pending");
  const waitMuse = mapRunStatus({ runState: "running", stages: [st("idea", "pending", { waitText: "Waiting for a Muse worker to take the video" })], openReview: null });
  assert.equal(waitMuse.status, "working");
  assert.match(waitMuse.message, /Muse worker/);
  const working = mapRunStatus({ runState: "running", stages: [st("idea", "passed"), st("research", "passed"), st("script", "passed"), st("html-design", "running")], openReview: null });
  assert.deepEqual([working.status, working.stage], ["working", "html-design"]);
  assert.match(working.message, /HTML design/);
  const review = mapRunStatus({ runState: "waiting-human", stages: [st("render", "waiting-human")], openReview: { stage: "render", kind: "approval", detail: "Muse made it" } });
  assert.deepEqual([review.status, review.stage], ["waiting_review", "render"]);
  assert.match(review.message, /ready for review/);
  const gate = mapRunStatus({ runState: "waiting-human", stages: [], openReview: { stage: "qc", kind: "gate-failure", detail: "clipping" } });
  assert.match(gate.message, /did not pass/);
  const err = mapRunStatus({ runState: "waiting-human", stages: [], openReview: { stage: "voice", kind: "stage-error", detail: "x" } });
  assert.match(err.message, /error/);
  assert.equal(mapRunStatus({ runState: "done", stages: [st("qc", "passed")], openReview: null }).status, "done");
  assert.equal(mapRunStatus({ runState: "cancelled", stages: [], openReview: null }).status, "cancelled");
  const failed = mapRunStatus({ runState: "failed", stages: [st("render", "failed", { error: "worker lost" })], openReview: null });
  assert.deepEqual([failed.status, failed.stage], ["failed", "render"]);
  assert.match(failed.message, /worker lost/);
  assert.ok(failed.message.length < 300);
});

test("settled statuses and the wait loop", async () => {
  assert.equal(isSettledStatus("working"), false);
  assert.equal(isSettledStatus("waiting_review"), true);
  assert.equal(isSettledStatus("failed"), true);
  let t = 0;
  const reads: string[] = [];
  const seq: Array<{ status: "pending" | "working" | "done" }> = [{ status: "pending" }, { status: "working" }, { status: "done" }, { status: "done" }];
  const r = await waitForStatus(async () => { const x = seq.shift()!; reads.push(x.status); return x; }, { maxMs: 30_000, intervalMs: 2500, sleep: async (ms) => { t += ms; }, now: () => t });
  assert.equal(r.status, "done");
  assert.equal(reads.length, 3);
  assert.equal(t, 5000);
  // Never settles: stops at the cap instead of looping forever.
  let t2 = 0;
  let n = 0;
  const w = await waitForStatus(async () => { n++; return { status: "working" as const }; }, { maxMs: 10_000, intervalMs: 2500, sleep: async (ms) => { t2 += ms; }, now: () => t2 });
  assert.equal(w.status, "working");
  assert.equal(n, 5);
  // wait 0: one read.
  let m = 0;
  await waitForStatus(async () => { m++; return { status: "working" as const }; }, { maxMs: 0, sleep: async () => {}, now: () => 0 });
  assert.equal(m, 1);
});

// --- result

const RESULT: ResultInput = {
  run: { id: RUN, code: "VS-0042", topic: "Bridges", channelName: "Odd Facts", format: "short", language: "en", durationSec: 45, styleId: "html-page-news", direction: "Try a quiet angle" },
  status: { status: "waiting_review", stage: "render", message: "ready" },
  produce: {
    idea: { title: "Why bridges hum", angle: "wind", why: "curious" },
    script: "Bridges hum.",
    design: { note: "n", scenes: [{ beat: "hook", seconds: 5, caption: "Bridges hum." }] },
    note: "I took the second angle and dropped the first.",
    sources: [{ claim: "c", url: "https://example.org" }],
    skillsUsed: [{ id: "kinetic-type", how: "pacing" }],
    memory: "keep captions short",
  },
  preview: { stills: [{ artifactId: "a1", atSec: 1 }, { artifactId: "a2", atSec: 9 }], consoleErrors: [], blocked: [], failed: null },
  qc: [{ gate: "G-technical", passed: true, score: 96, issues: [] }],
  review: { open: { id: "r1", stage: "render", kind: "approval", summary: "Muse produced it" }, lastDecision: null },
};

test("result shaping, inline and as links", () => {
  const stills = pickStills(RESULT.preview!.stills);
  const inline = shapeRunResult(RESULT, { sentStills: stills, skippedStills: 0, inline: true }) as Record<string, any>;
  assert.equal(inline.code, "VS-0042");
  assert.equal(inline.idea.title, "Why bridges hum");
  assert.equal(inline.narration_script, "Bridges hum.");
  assert.equal(inline.scenes[0].caption, "Bridges hum.");
  assert.equal(inline.measure.verified, true);
  assert.equal(inline.review.can_steer, true);
  assert.match(inline.stills_note, /2 preview stills follow as images/);
  assert.equal(inline.stills[0].download_path, undefined);
  const rest = shapeRunResult(RESULT, { sentStills: stills, skippedStills: 0, inline: false }) as Record<string, any>;
  assert.equal(rest.stills[0].download_path, "/api/agent/artifacts/a1");
  assert.ok(!JSON.stringify(inline).includes("base64"));
});

test("result with no produce output and no stills says so", () => {
  const empty = shapeRunResult({ ...RESULT, produce: null, preview: null, qc: [], review: { open: null, lastDecision: null }, status: { status: "working", stage: "idea", message: "w" } }, { sentStills: [], skippedStills: 0, inline: true }) as Record<string, any>;
  assert.equal(empty.idea, null);
  assert.deepEqual(empty.scenes, []);
  assert.equal(empty.measure, null);
  assert.match(empty.stills_note, /No preview stills/);
  assert.equal(empty.review.state, "none");
  assert.equal(empty.review.can_steer, false);
  const noneSent = shapeRunResult(RESULT, { sentStills: [], skippedStills: 2, inline: true }) as Record<string, any>;
  assert.match(noneSent.stills_note, /none was sent/);
});

test("run_result lists the run's workspace, page and video with agent download paths, or nulls", () => {
  const none = shapeRunResult(RESULT, { sentStills: [], skippedStills: 0, inline: false }) as Record<string, any>;
  assert.deepEqual(none.files, { workspace: null, page: null, video: null });
  const r = shapeRunResult(
    {
      ...RESULT,
      files: {
        workspace: { artifactId: "w1", attempt: 2, files: 14, bytes: 9000, sha256: "a".repeat(64) },
        page: { artifactId: "p1", bytes: 4000, sha256: "b".repeat(64) },
        video: { artifactId: "v1", name: "agent-video.mp4", bytes: 1_000_000, sha256: "c".repeat(64) },
      },
    },
    { sentStills: [], skippedStills: 0, inline: false },
  ) as Record<string, any>;
  assert.deepEqual(r.files.workspace, { attempt: 2, files: 14, bytes: 9000, sha256: "a".repeat(64), url: "/api/agent/artifacts/w1" });
  assert.deepEqual(r.files.page, { name: "agent-page.json", bytes: 4000, sha256: "b".repeat(64), url: "/api/agent/artifacts/p1" });
  assert.equal(r.files.video.url, "/api/agent/artifacts/v1");
  assert.equal(r.files.video.name, "agent-video.mp4");
});

test("a preview with errors is not verified", () => {
  const r = shapeRunResult({ ...RESULT, preview: { stills: [{ artifactId: "a", atSec: 1 }], consoleErrors: ["boom"], blocked: [], failed: null } }, { sentStills: [], skippedStills: 0, inline: false }) as Record<string, any>;
  assert.equal(r.measure.verified, false);
});

test("stills: at most four spread over time; size caps skip big ones and keep the total", () => {
  const many = Array.from({ length: 10 }, (_, i) => ({ artifactId: `a${i}`, atSec: i * 3 }));
  const picked = pickStills(many);
  assert.equal(picked.length, 4);
  assert.equal(picked[0]!.artifactId, "a0");
  assert.equal(picked[3]!.artifactId, "a9");
  assert.deepEqual(pickStills([{ artifactId: "x", atSec: 5 }, { artifactId: "y", atSec: 1 }]).map((s) => s.artifactId), ["y", "x"]);
  assert.deepEqual(fitStillSizes([100, 500 * 1024, 0, 300 * 1024]), [true, false, false, true]);
  assert.deepEqual(fitStillSizes([390 * 1024, 390 * 1024, 390 * 1024, 390 * 1024]), [true, true, true, false]);
});

// --- steer and visibility

test("steer is refused unless the run waits for review", () => {
  assert.equal(steerRefusal("waiting-human", { id: "r" }), null);
  assert.match(steerRefusal("running", null)!, /not waiting for review/);
  assert.match(steerRefusal("done", null)!, /finished/);
  assert.match(steerRefusal("cancelled", null)!, /cancelled/);
  assert.match(steerRefusal("waiting-human", null)!, /waiting_review|not waiting/);
});

test("staff sees any run, others only their own", () => {
  assert.equal(canSeeRun("staff", "k1", "k2"), true);
  assert.equal(canSeeRun("staff", "k1", null), true);
  assert.equal(canSeeRun("generate", "k1", "k1"), true);
  assert.equal(canSeeRun("generate", "k1", "k2"), false);
  assert.equal(canSeeRun("read", "k1", null), false);
});

test("an agent key reads only image stills of runs it may see", () => {
  const base = { tier: "generate" as const, keyId: "k1", contentType: "image/jpeg", runKeyId: "k1" as string | null | undefined };
  assert.equal(canReadStill(base), true);
  assert.equal(canReadStill({ ...base, runKeyId: "k2" }), false);
  assert.equal(canReadStill({ ...base, runKeyId: null }), false);
  assert.equal(canReadStill({ ...base, runKeyId: undefined }), false);
  assert.equal(canReadStill({ ...base, tier: "read" }), true);
  assert.equal(canReadStill({ ...base, tier: "staff", runKeyId: "k2" }), true);
  assert.equal(canReadStill({ ...base, tier: "staff", runKeyId: null }), true);
  assert.equal(canReadStill({ ...base, tier: "staff", runKeyId: undefined }), false);
  assert.equal(canReadStill({ ...base, contentType: "video/mp4" }), false);
  assert.equal(canReadStill({ ...base, contentType: null }), false);
});

test("agentStyleMode maps html-design to produce, scene-spec to staged, and refuses other recipes", () => {
  assert.equal(agentStyleMode("html-design"), "produce");
  assert.equal(agentStyleMode("scene-spec"), "staged");
  assert.equal(agentStyleMode("image-sequence"), null);
  assert.equal(agentStyleMode("hermes-skill"), null);
});

test("result shaping reads staged idea, script and scenes for scene-spec runs", () => {
  const shaped = shapeRunResult(
    {
      ...RESULT,
      run: { ...RESULT.run, styleId: "blocky-story" },
      produce: null,
      staged: {
        idea: { title: "No Talking Allowed", angle: "rules on the board", hook: "Rule one: nobody speaks." },
        script: "Rule one: nobody speaks in room 30.",
        scenes: [{ beat: "hook", seconds: 4, caption: "Rule one: nobody speaks." }],
      },
      preview: null,
    },
    { sentStills: [], skippedStills: 0, inline: true },
  ) as Record<string, any>;
  assert.equal(shaped.idea.title, "No Talking Allowed");
  assert.equal(shaped.narration_script, "Rule one: nobody speaks in room 30.");
  assert.equal(shaped.scenes.length, 1);
  assert.equal(shaped.scenes[0].caption, "Rule one: nobody speaks.");
  assert.equal(shaped.muse_note, null);
});
