import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { agentSkillsBundle } from "../agent-skills.ts";
import {
  HERMES_SKILL_LIMITS,
  HERMES_SKILL_TOOLS,
  HERMES_SKILL_WRITE_TOOLS,
  decideSkillAccess,
  decideSkillRate,
  getSkill,
  isHermesSkillTool,
  libraryFromBundle,
  listSkillVersions,
  mergePins,
  parseGetArgs,
  parseIssueArgs,
  parseSearchArgs,
  parseVersionsArgs,
  pinLine,
  pinOf,
  reportReceipt,
  safeSkillPath,
  searchSkills,
  truncateUtf8,
  validateSkillIssuesArgs,
} from "./hermes-skills-gateway.ts";
import { contextRefText, buildFacadeContext, parseContextRef, type FacadeContextInput } from "./muse-facade.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const sha = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");

function fixture(skillBody = "# Breakdown\nDo the thing.\n") {
  const meta = { name: "/breakdown", description: "Makes an exploded view animation", requires: ["ffmpeg"], curation: ["1.0.0 first curated pass"] };
  const mk = (id: string, status: "curated" | "candidate", packs: string[], body: string, desc: string) => ({
    id,
    status,
    version: "1.0.0",
    kit: null,
    packs,
    sha256: sha(id + body),
    files: new Map<string, Uint8Array>([
      ["skill.json", enc(JSON.stringify({ ...meta, name: `/${id}`, description: desc }))],
      ["files/SKILL.md", enc(body)],
      ["files/logo.png", new Uint8Array([137, 80, 78, 71, 0, 1, 2])],
      ["files/build.py", enc("print('x')\n")],
    ]),
  });
  return libraryFromBundle(
    agentSkillsBundle({
      commit: "abc123",
      kits: [],
      skills: [
        mk("breakdown", "candidate", ["exploded-view"], skillBody, "Makes a 3D exploded view animation for a reel"),
        mk("dan-koe", "curated", ["dan-koe-typography"], "# Dan Koe\n", "Typographic quote reels"),
        mk("graph", "candidate", [], "# Graph\n", "Animated charts and exploded numbers"),
      ],
    }),
  );
}
const HERMES = [
  { name: "breakdown", description: "same name as a library skill", category: "video" },
  { name: "hermes-memory", description: "Remembers things between chats", category: "memory" },
  { name: "web-research", description: "Searches the web for a topic", category: "research" },
];

test("tools: four names, one write tool", () => {
  assert.deepEqual([...HERMES_SKILL_TOOLS], ["hermes-search-skills", "hermes-get-skill", "hermes-list-skill-versions", "hermes-report-skill-issue"]);
  assert.deepEqual([...HERMES_SKILL_WRITE_TOOLS], ["hermes-report-skill-issue"]);
  assert.equal(isHermesSkillTool("hermes-get-skill"), true);
  assert.equal(isHermesSkillTool("get-run"), false);
  assert.equal(isHermesSkillTool(7), false);
});

test("library: metadata from skill.json, version and sha from the bundle, files with computed sha, text only inlined", () => {
  const lib = fixture();
  const b = lib.skills.find((s) => s.id === "breakdown")!;
  assert.equal(lib.commit, "abc123");
  assert.equal(b.name, "/breakdown");
  assert.equal(b.version, "1.0.0");
  assert.deepEqual(b.requires, ["ffmpeg"]);
  assert.deepEqual(b.changelog, ["1.0.0 first curated pass"]);
  assert.deepEqual(b.files.map((f) => f.path), ["SKILL.md", "build.py", "logo.png"]);
  assert.equal(b.files[0]!.sha256, sha("# Breakdown\nDo the thing.\n"));
  assert.equal(b.texts["SKILL.md"], "# Breakdown\nDo the thing.\n");
  assert.equal(b.texts["logo.png"], undefined);
});

test("library: the real vendored styles match lock.json", () => {
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "styles");
  const lock = JSON.parse(readFileSync(path.join(dir, "lock.json"), "utf8")) as { skills: Array<{ id: string; status: "curated" | "candidate"; version: string; kit?: string; packs?: string[]; sha256: string; files: Record<string, string> }> };
  const skills = lock.skills.map((s) => ({
    id: s.id,
    status: s.status,
    version: s.version,
    kit: s.kit ?? null,
    packs: s.packs ?? [],
    sha256: s.sha256,
    files: new Map(Object.keys(s.files).map((rel) => [rel, new Uint8Array(readFileSync(path.join(dir, "skills", s.status, s.id, rel)))])),
  }));
  const lib = libraryFromBundle(agentSkillsBundle({ commit: null, kits: [], skills }));
  assert.ok(lib.skills.length > 0);
  for (const s of lib.skills) {
    const want = lock.skills.find((x) => x.id === s.id)!;
    assert.equal(s.sha256, want.sha256);
    for (const f of s.files) assert.equal(f.sha256, want.files[`files/${f.path}`], `${s.id}/${f.path}`);
    assert.ok(s.texts["SKILL.md"], `${s.id} has SKILL.md text`);
    assert.ok(s.name.length > 0);
  }
});

test("search: ranking, limit, library wins, Hermes names merged, content_available", () => {
  const lib = fixture();
  const hits = searchSkills(lib, HERMES, "exploded view", 8);
  assert.equal(hits[0]!.id, "breakdown");
  assert.equal(hits[0]!.source, "library");
  assert.equal(hits[0]!.also_listed_by_hermes, true);
  assert.equal(hits[0]!.content_available, true);
  assert.equal(hits[0]!.sha256, lib.skills[0]!.sha256);
  // "breakdown" is listed once even though Hermes has it too
  assert.equal(searchSkills(lib, HERMES, "", 20).filter((h) => h.id === "breakdown").length, 1);
  const web = searchSkills(lib, HERMES, "web research", 8);
  assert.equal(web[0]!.id, "web-research");
  assert.equal(web[0]!.source, "hermes-live");
  assert.equal(web[0]!.content_available, false);
  assert.equal(web[0]!.version, undefined);
  assert.equal(web[0]!.sha256, undefined);
  assert.equal(searchSkills(lib, HERMES, "", 2).length, 2);
  assert.deepEqual(searchSkills(lib, HERMES, "zzzz-nothing", 8), []);
});

test("search: a tie goes to the library", () => {
  const hits = searchSkills(fixture(), [{ name: "aaa", description: "a reel", category: "x" }], "reel", 8);
  assert.equal(new Set(hits.map((h) => h.score)).size, 1);
  assert.deepEqual(hits.map((h) => h.source), ["library", "library", "hermes-live"]);
});

test("search arguments: defaults, caps, unknown keys, control characters", () => {
  assert.deepEqual(parseSearchArgs({}), { ok: true, value: { query: "", limit: 8 } });
  assert.deepEqual(parseSearchArgs({ query: "a\u0000b ", limit: 99 }), { ok: true, value: { query: "ab", limit: 20 } });
  assert.equal(parseSearchArgs({ query: "x".repeat(201) }).ok, false);
  assert.equal(parseSearchArgs({ limit: 0 }).ok, false);
  assert.equal(parseSearchArgs({ nope: 1 }).ok, false);
});

test("get at the vendored version gives the file, the pin and the untrusted note", () => {
  const lib = fixture();
  const r = getSkill(lib, HERMES, { id: "breakdown", version: "1.0.0" });
  assert.equal(r.status, 200);
  const b = r.body as Record<string, any>;
  assert.equal(b.source, "library");
  assert.equal(b.file.path, "SKILL.md");
  assert.equal(b.file.content, "# Breakdown\nDo the thing.\n");
  assert.equal(b.file.truncated, false);
  assert.deepEqual(b.pinned, { id: "breakdown", version: "1.0.0", sha256: lib.skills[0]!.sha256, source: "library" });
  assert.equal(typeof b.untrusted, "string");
  assert.equal(getSkill(lib, HERMES, { id: "breakdown", file: "files/build.py" }).status, 200);
});

test("get with an unknown version is a 404 naming the known versions", () => {
  const r = getSkill(fixture(), HERMES, { id: "breakdown", version: "0.9.0" });
  assert.equal(r.status, 404);
  assert.match(String(r.body.error), /Known versions: 1\.0\.0/);
});

test("get of a Hermes-only skill says content_available false and gives no pin", () => {
  const r = getSkill(fixture(), HERMES, { id: "web-research" });
  assert.equal(r.status, 200);
  assert.equal(r.body.source, "hermes-live");
  assert.equal(r.body.content_available, false);
  assert.equal(r.body.pinned, null);
  assert.equal(r.body.file, undefined);
  assert.equal(getSkill(fixture(), HERMES, { id: "nothing-here" }).status, 404);
});

test("get caps one file at 48 KB, safely on multibyte text, and says so", () => {
  const big = "é".repeat(40000) + "\n";
  const lib = fixture(big);
  const r = getSkill(lib, HERMES, { id: "breakdown" });
  const f = (r.body as Record<string, any>).file;
  assert.equal(f.truncated, true);
  assert.ok(Buffer.byteLength(f.content) <= HERMES_SKILL_LIMITS.contentBytes);
  assert.ok(!f.content.includes("\uFFFD"));
  assert.equal(f.bytes, Buffer.byteLength(big));
  assert.ok(JSON.stringify(r.body).length < 64 * 1024);
});

test("truncateUtf8 never splits a character", () => {
  assert.deepEqual(truncateUtf8("abc", 3), { text: "abc", truncated: false });
  assert.deepEqual(truncateUtf8("aé", 2), { text: "a", truncated: true });
  assert.deepEqual(truncateUtf8("日本語", 7), { text: "日本", truncated: true });
});

test("get refuses a path outside the skill, a file the skill does not list, and a binary file", () => {
  for (const bad of ["../x", "/etc/passwd", "a/../b", "a\\b", "", "a//b", "./x"]) assert.equal(safeSkillPath(bad), false, bad);
  assert.equal(parseGetArgs({ id: "breakdown", file: "../../lock.json" }).ok, false);
  assert.equal(parseGetArgs({ id: "breakdown", file: "/etc/passwd" }).ok, false);
  assert.equal(parseGetArgs({ id: "breakdown", version: "1" }).ok, false);
  assert.equal(parseGetArgs({ id: "" }).ok, false);
  assert.equal(parseGetArgs({ id: "x", extra: 1 }).ok, false);
  const lib = fixture();
  assert.equal(getSkill(lib, HERMES, { id: "breakdown", file: "skill.json" }).status, 404);
  assert.equal(getSkill(lib, HERMES, { id: "breakdown", file: "missing.md" }).status, 404);
  const bin = getSkill(lib, HERMES, { id: "breakdown", file: "logo.png" });
  assert.equal(bin.status, 422);
  assert.match(String(bin.body.error), /binary/);
});

test("versions: library gives the current one with a note, Hermes-only says unknown", () => {
  const lib = fixture();
  const v = listSkillVersions(lib, HERMES, "breakdown");
  const vs = (v.body as Record<string, any>).versions;
  assert.equal(vs.length, 1);
  assert.equal(vs[0].version, "1.0.0");
  assert.equal(vs[0].lock_commit, "abc123");
  assert.deepEqual(vs[0].changelog, ["1.0.0 first curated pass"]);
  assert.match(String(v.body.note), /Older versions are not served/);
  const h = listSkillVersions(lib, HERMES, "web-research");
  assert.equal(h.body.versions_known, false);
  assert.equal(listSkillVersions(lib, HERMES, "nope-nope").status, 404);
  assert.equal(parseVersionsArgs({}).ok, false);
});

test("report parsing: kind enum, limits, control characters, unknown keys, school data refused", () => {
  const ok = parseIssueArgs({ id: "breakdown", version: "1.0.0", kind: "broken", summary: "build.py\u0007 fails", detail: "line 1\nline 2", proposed_change: "use python3" });
  assert.deepEqual(ok, { ok: true, value: { skillId: "breakdown", version: "1.0.0", kind: "broken", summary: "build.py fails", detail: "line 1\nline 2", proposedChange: "use python3" } });
  assert.equal(parseIssueArgs({ id: "b", kind: "nope", summary: "x" }).ok, false);
  assert.equal(parseIssueArgs({ id: "b", kind: "other", summary: "" }).ok, false);
  assert.equal(parseIssueArgs({ id: "b", kind: "other", summary: "x".repeat(201) }).ok, false);
  assert.equal(parseIssueArgs({ id: "b", kind: "other", summary: "a\nb" }).ok, false);
  assert.equal(parseIssueArgs({ id: "b", kind: "other", summary: "x", detail: "d".repeat(1501) }).ok, false);
  assert.equal(parseIssueArgs({ id: "b", kind: "other", summary: "x", wat: 1 }).ok, false);
  const school = parseIssueArgs({ id: "b", kind: "other", summary: "x", detail: "login at akun belajar.id of the teacher" });
  assert.equal(school.ok, false);
  assert.equal(parseIssueArgs({ id: "b", kind: "other", summary: "ok", proposed_change: "mail x@smk1.sch.id" }).ok, false);
});

test("rate decisions: per job, per worker hour, reports per job", () => {
  assert.equal(decideSkillRate({ jobCalls: 59, workerCallsLastHour: 0 }).ok, true);
  assert.equal(decideSkillRate({ jobCalls: 60, workerCallsLastHour: 0 }).ok, false);
  const hour = decideSkillRate({ jobCalls: 0, workerCallsLastHour: 300 });
  assert.equal(hour.ok, false);
  assert.equal(!hour.ok && hour.status, 429);
  assert.equal(decideSkillRate({ tool: "hermes-report-skill-issue", jobCalls: 5, workerCallsLastHour: 5, jobReports: 5 }).ok, false);
  assert.equal(decideSkillRate({ tool: "hermes-report-skill-issue", jobCalls: 5, workerCallsLastHour: 5, jobReports: 4 }).ok, true);
  assert.equal(decideSkillRate({ tool: "hermes-get-skill", jobCalls: 5, workerCallsLastHour: 5, jobReports: 9 }).ok, true);
});

test("access: a worker without hermes-skills gets a 403 naming the update, a revoked or missing one a 401", () => {
  assert.deepEqual(decideSkillAccess({ workerCapabilities: ["agent-task", "hermes-skills"], workerStatus: "active" }), { ok: true });
  const old = decideSkillAccess({ workerCapabilities: ["agent-task"], workerStatus: "active" });
  assert.equal(!old.ok && old.status, 403);
  assert.match(!old.ok ? old.error : "", /update the worker to 0\.24\.0/i);
  const revoked = decideSkillAccess({ workerCapabilities: ["hermes-skills"], workerStatus: "revoked" });
  assert.equal(!revoked.ok && revoked.status, 401);
  assert.equal(decideSkillAccess({ workerCapabilities: null, workerStatus: null }).ok, false);
  assert.equal(decideSkillAccess({ workerCapabilities: ["hermes-skills"], workerStatus: "draining" }).ok, true);
});

test("pins: line, merge by id@version", () => {
  const lib = fixture();
  const p = pinOf(lib.skills[0]!);
  assert.match(pinLine(p), /^Skill used: breakdown@1\.0\.0 sha256 [0-9a-f]{12} \(library\)$/);
  assert.deepEqual(mergePins([p, p, { id: "graph", version: "1.0.0", sha256: "ab" }, { id: 4 }, null]).map((x) => `${x.id}@${x.version}`), ["breakdown@1.0.0", "graph@1.0.0"]);
});

test("receipt text", () => {
  assert.match(String(reportReceipt({ code: "SI-0001", skillId: "breakdown", kind: "broken", duplicate: false }).recorded), /SI-0001/);
  assert.equal(reportReceipt({ code: "SI-0001", skillId: "b", kind: "broken", duplicate: true }).duplicate, true);
});

test("muse_skill_issues arguments", () => {
  assert.deepEqual(validateSkillIssuesArgs({}), { ok: true, value: { status: "open", limit: 20 } });
  assert.deepEqual(validateSkillIssuesArgs({ status: "all", skill: "breakdown", limit: 500 }), { ok: true, value: { status: "all", skill: "breakdown", limit: 50 } });
  assert.equal(validateSkillIssuesArgs({ status: "weird" }).ok, false);
  assert.equal(validateSkillIssuesArgs({ x: 1 }).ok, false);
  assert.equal(validateSkillIssuesArgs({ limit: 0 }).ok, false);
});

test("skill context refs: parsing, canonical text, and pinned_skills only with a skill ref", () => {
  assert.deepEqual(parseContextRef("skill:breakdown"), { ok: true, value: { kind: "skill", skillId: "breakdown" } });
  assert.deepEqual(parseContextRef("Skill:Breakdown@1.0.0"), { ok: true, value: { kind: "skill", skillId: "breakdown", version: "1.0.0" } });
  for (const bad of ["skill:", "skill:a", "skill:x@1", "skill:x@1.0", "skill:x@1.0.0@2", "skill:-x", "skill:a b"]) assert.equal(parseContextRef(bad).ok, false, bad);
  const r = parseContextRef("skill:breakdown@1.0.0");
  assert.equal(r.ok && contextRefText(r.value), "skill:breakdown@1.0.0");
  const base: FacadeContextInput = {
    task: { code: "MU-0001", type: "general", objective: "o", permissions: { readRun: true, writeArtifacts: false, requestRender: false, externalActions: false } },
    thread: { objective: "o", summary: "", decisions: [], openQuestions: [], contextVersion: 0, contextHash: null },
    run: null,
    refs: [{ ref: "a note" }],
    answers: [],
  };
  const plain = JSON.parse(buildFacadeContext(base).files.find((f) => f.name === "CONTEXT.json")!.text);
  assert.equal("pinned_skills" in plain, false);
  const pin = { id: "breakdown", version: "1.0.0", sha256: "ab".repeat(32), source: "library" as const };
  const withSkill = JSON.parse(buildFacadeContext({ ...base, refs: [...base.refs, { ref: "skill:breakdown@1.0.0", skill: pin }] }).files.find((f) => f.name === "CONTEXT.json")!.text);
  assert.deepEqual(withSkill.pinned_skills, [pin]);
});
