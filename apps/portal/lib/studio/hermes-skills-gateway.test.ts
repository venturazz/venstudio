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
  PUBLISH_LIMITS,
  autoVersion,
  compareSemver,
  decidePublishRate,
  fileSha256,
  latestPublished,
  parsePublishArgs,
  publishConflictMessage,
  publishDecision,
  publishIdClash,
  publishedListBody,
  publishedVersionsOf,
  skillSha256,
  validatePublishedListArgs,
  type PublishedSkill,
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

// ---------------------------------------------------------------------------------------------------------------
// Hermes-published skills

const P_ARGS = { id: "venstudio-render-pipeline", version: "1.2.0", description: "How Hermes renders a run", changelog: "Adds the audio step", files: [{ path: "SKILL.md", text: "# Render pipeline\n" }, { path: "references/steps.md", text: "1. audio\n" }] };

test("publish arguments: a good call gives sorted files with digests and the skill digest", () => {
  const p = parsePublishArgs({ ...P_ARGS, files: [...P_ARGS.files].reverse() });
  assert.ok(p.ok);
  if (!p.ok) return;
  assert.equal(p.value.id, "venstudio-render-pipeline");
  assert.equal(p.value.version, "1.2.0");
  assert.equal(p.value.versionAuto, false);
  assert.deepEqual(p.value.files.map((f) => f.path), ["SKILL.md", "references/steps.md"]);
  assert.equal(p.value.files[0]!.sha256, sha("# Render pipeline\n"));
  assert.equal(p.value.files[0]!.bytes, Buffer.byteLength("# Render pipeline\n"));
  assert.equal(p.value.bytes, Buffer.byteLength("# Render pipeline\n") + Buffer.byteLength("1. audio\n"));
  const lines = `SKILL.md\u0000${sha("# Render pipeline\n")}\nreferences/steps.md\u0000${sha("1. audio\n")}\n`;
  assert.equal(p.value.sha256, sha(lines));
  assert.equal(skillSha256([...p.value.files].reverse()), p.value.sha256);
  assert.equal(fileSha256("é"), sha("é"));
  // Pre-release versions are fine.
  assert.ok(parsePublishArgs({ ...P_ARGS, version: "1.2.0-beta.1" }).ok);
});

test("publish arguments: no version gives 0.0.0-sha.<12 hex>, the same for the same content", () => {
  const a = parsePublishArgs({ id: "venstudio-html-design", files: [{ path: "SKILL.md", text: "# A\n" }] });
  const b = parsePublishArgs({ id: "venstudio-html-design", files: [{ path: "SKILL.md", text: "# A\n" }] });
  assert.ok(a.ok && b.ok);
  if (!a.ok || !b.ok) return;
  assert.equal(a.value.versionAuto, true);
  assert.match(a.value.version, /^0\.0\.0-sha\.[0-9a-f]{12}$/);
  assert.equal(a.value.version, autoVersion(a.value.sha256));
  assert.equal(a.value.version, b.value.version);
  assert.deepEqual(parseGetArgs({ id: "venstudio-html-design", version: a.value.version }), { ok: true, value: { id: "venstudio-html-design", version: a.value.version } });
  const ref = parseContextRef(`skill:venstudio-html-design@${a.value.version}`);
  assert.ok(ref.ok);
});

test("publish arguments: path rules, SKILL.md, unique paths, text only, ids, versions, unknown keys (422)", () => {
  const status = (raw: unknown) => {
    const p = parsePublishArgs(raw);
    return p.ok ? 200 : p.status;
  };
  for (const path of ["../x.md", "/etc/passwd", "a/../b", "a\\b", "./SKILL.md", "a//b", ""]) assert.equal(status({ ...P_ARGS, files: [P_ARGS.files[0], { path, text: "x" }] }), 422, path);
  assert.equal(status({ ...P_ARGS, files: [{ path: "docs/SKILL.md", text: "x" }] }), 422);
  const noSkill = parsePublishArgs({ ...P_ARGS, files: [{ path: "notes.md", text: "x" }] });
  assert.match(!noSkill.ok ? noSkill.error : "", /SKILL\.md is required/);
  assert.equal(status({ ...P_ARGS, files: [P_ARGS.files[0], { path: "skill.md", text: "x" }] }), 422);
  assert.equal(status({ ...P_ARGS, files: [{ path: "SKILL.md", text: "a\u0000b" }] }), 422);
  assert.equal(status({ ...P_ARGS, files: [{ path: "SKILL.md", text: 4 }] }), 422);
  assert.equal(status({ ...P_ARGS, files: [{ path: "SKILL.md", text: "x", mode: 1 }] }), 422);
  assert.equal(status({ ...P_ARGS, files: [] }), 422);
  assert.equal(status({ ...P_ARGS, files: "SKILL.md" }), 422);
  for (const id of ["", "A", "Venstudio", "-x", "a b", "x".repeat(64), "../x"]) assert.equal(status({ ...P_ARGS, id }), 422, id);
  for (const version of ["1", "1.0", "v1.0.0", "1.0.0-Beta", "1.0.0+build", 3]) assert.equal(status({ ...P_ARGS, version }), 422, String(version));
  assert.equal(status({ ...P_ARGS, extra: true }), 422);
  assert.equal(status({ ...P_ARGS, description: "d".repeat(PUBLISH_LIMITS.description + 1) }), 422);
  assert.equal(status({ ...P_ARGS, changelog: "c".repeat(PUBLISH_LIMITS.changelog + 1) }), 422);
  assert.equal(status(null), 422);
});

test("publish arguments: caps are 413 (files, one file, all files together)", () => {
  const status = (raw: unknown) => {
    const p = parsePublishArgs(raw);
    return p.ok ? 200 : p.status;
  };
  const many = Array.from({ length: 51 }, (_, i) => ({ path: i === 0 ? "SKILL.md" : `f${i}.md`, text: "x" }));
  assert.equal(status({ ...P_ARGS, files: many }), 413);
  assert.equal(status({ ...P_ARGS, files: many.slice(0, 50) }), 200);
  assert.equal(status({ ...P_ARGS, files: [{ path: "SKILL.md", text: "x".repeat(PUBLISH_LIMITS.fileBytes) }] }), 200);
  assert.equal(status({ ...P_ARGS, files: [{ path: "SKILL.md", text: "x".repeat(PUBLISH_LIMITS.fileBytes + 1) }] }), 413);
  // Bytes, not characters: 2-byte characters reach the cap at half the length.
  assert.equal(status({ ...P_ARGS, files: [{ path: "SKILL.md", text: "é".repeat(PUBLISH_LIMITS.fileBytes / 2 + 1) }] }), 413);
  const third = "x".repeat(200 * 1024);
  assert.equal(status({ ...P_ARGS, files: [{ path: "SKILL.md", text: third }, { path: "b.md", text: third }, { path: "c.md", text: third }] }), 413);
});

test("publish arguments: school data and secrets are refused", () => {
  const school = parsePublishArgs({ ...P_ARGS, files: [{ path: "SKILL.md", text: "Log in with akun belajar.id" }] });
  assert.ok(!school.ok && school.status === 422 && /belajar\.id/.test(school.error));
  assert.equal(parsePublishArgs({ ...P_ARGS, description: "mail guru@smkn1.sch.id" }).ok, false);
  assert.equal(parsePublishArgs({ ...P_ARGS, changelog: "NISN: 0123456789" }).ok, false);
  const key = parsePublishArgs({ ...P_ARGS, files: [{ path: "SKILL.md", text: "token vsk_abcdefghijklmnopqrstuvwxyz012345" }] });
  assert.ok(!key.ok && /secret/.test(key.error));
  assert.equal(parsePublishArgs({ ...P_ARGS, files: [{ path: "SKILL.md", text: "-----BEGIN OPENSSH PRIVATE KEY-----\nabc" }] }).ok, false);
});

test("publish decision: insert, replay for the same digest, conflict with the 409 text", () => {
  assert.equal(publishDecision(null, "aa"), "insert");
  assert.equal(publishDecision({ sha256: "aa" }, "aa"), "replay");
  assert.equal(publishDecision({ sha256: "aa" }, "bb"), "conflict");
  assert.equal(publishConflictMessage("venstudio-html-design", "1.0.0"), "version 1.0.0 of venstudio-html-design is already published with different content; publish a new version");
  assert.match(String(publishIdClash(fixture(), "breakdown")), /venstudio-styles/);
  assert.equal(publishIdClash(fixture(), "venstudio-html-design"), null);
  assert.equal(decidePublishRate(59).ok, true);
  const r = decidePublishRate(60);
  assert.equal(!r.ok && r.status, 429);
});

function pub(id: string, version: string, createdAt: string, text = `# ${id} ${version}\n`, description = `${id} skill`): PublishedSkill {
  const files = [{ path: "SKILL.md", sha256: sha(text), bytes: Buffer.byteLength(text), text }];
  return { id, version, sha256: skillSha256(files), description, changelog: `changes in ${version}`, files, bytes: files[0]!.bytes, createdAt };
}
const PUBLISHED = [
  pub("venstudio-render-pipeline", "1.0.0", "2026-12-01T00:00:00.000Z", "# old\n", "Render pipeline for exploded view reels"),
  pub("venstudio-render-pipeline", "1.1.0", "2026-12-02T00:00:00.000Z", "# new\n", "Render pipeline for exploded view reels"),
  pub("web-research", "2.0.0", "2026-12-03T00:00:00.000Z", "# web\n", "Searches the web for a topic"),
];

test("search with published skills: published > library > Hermes names on a tie, one entry per id", () => {
  const lib = fixture();
  const tie = searchSkills(lib, [{ name: "zzz", description: "a reel", category: "x" }], "reel", 20, [pub("aaa", "1.0.0", "2026-12-01T00:00:00.000Z", "x", "a reel")]);
  assert.equal(new Set(tie.map((h) => h.score)).size, 1);
  assert.deepEqual(tie.map((h) => h.source), ["hermes-published", "library", "library", "hermes-live"]);
  const all = searchSkills(lib, HERMES, "", 20, PUBLISHED);
  assert.deepEqual(all.map((h) => `${h.source}:${h.id}`), [
    "hermes-published:venstudio-render-pipeline",
    "hermes-published:web-research",
    "library:breakdown",
    "library:dan-koe",
    "library:graph",
    "hermes-live:hermes-memory",
  ]);
  const render = all[0]!;
  assert.equal(render.version, "1.1.0");
  assert.equal(render.versions, 2);
  assert.equal(render.content_available, true);
  assert.equal(render.published_at, "2026-12-02T00:00:00.000Z");
  // web-research is published and listed by Hermes: one entry, from the publish, with content.
  const web = all.find((h) => h.id === "web-research")!;
  assert.equal(web.also_listed_by_hermes, true);
  assert.equal(web.content_available, true);
  // A published row with a library id never shadows the library.
  const shadow = searchSkills(lib, [], "breakdown", 5, [pub("breakdown", "9.0.0", "2026-12-04T00:00:00.000Z")]);
  assert.deepEqual(shadow.map((h) => `${h.source}:${h.id}`), ["library:breakdown"]);
  // Without published skills the answer is what Phase 3 gave.
  assert.deepEqual(searchSkills(lib, HERMES, "exploded view", 8, []), searchSkills(lib, HERMES, "exploded view", 8));
});

test("get with published skills: newest by default, a pinned version on request, source and pin hermes-published", () => {
  const lib = fixture();
  const r = getSkill(lib, HERMES, { id: "venstudio-render-pipeline" }, PUBLISHED);
  assert.equal(r.status, 200);
  const b = r.body as Record<string, any>;
  assert.equal(b.source, "hermes-published");
  assert.equal(b.version, "1.1.0");
  assert.equal(b.file.content, "# new\n");
  assert.equal(b.versions, 2);
  assert.equal(b.changelog, "changes in 1.1.0");
  assert.deepEqual(b.pinned, { id: "venstudio-render-pipeline", version: "1.1.0", sha256: PUBLISHED[1]!.sha256, source: "hermes-published" });
  assert.equal(typeof b.untrusted, "string");
  assert.equal(b.files[0].text, undefined);
  const old = getSkill(lib, HERMES, { id: "venstudio-render-pipeline", version: "1.0.0" }, PUBLISHED).body as Record<string, any>;
  assert.equal(old.file.content, "# old\n");
  assert.equal(old.pinned.version, "1.0.0");
  const missing = getSkill(lib, HERMES, { id: "venstudio-render-pipeline", version: "3.0.0" }, PUBLISHED);
  assert.equal(missing.status, 404);
  assert.match(String(missing.body.error), /Known versions: 1\.1\.0, 1\.0\.0/);
  assert.equal(getSkill(lib, HERMES, { id: "venstudio-render-pipeline", file: "nope.md" }, PUBLISHED).status, 404);
  // A version read as metadata only (no text) is not served as empty.
  const noText = { ...PUBLISHED[1]!, files: PUBLISHED[1]!.files.map(({ text: _t, ...f }) => f) };
  assert.equal(getSkill(lib, HERMES, { id: "venstudio-render-pipeline" }, [noText]).status, 503);
  // web-research is published: its content wins over the Hermes name-only entry.
  assert.equal(getSkill(lib, HERMES, { id: "web-research" }, PUBLISHED).body.source, "hermes-published");
  // Library skills still come from the library, and a published row with a library id is ignored.
  const libGet = getSkill(lib, HERMES, { id: "breakdown" }, [pub("breakdown", "9.0.0", "2026-12-04T00:00:00.000Z")]).body as Record<string, any>;
  assert.equal(libGet.source, "library");
  assert.equal(libGet.pinned.source, "library");
  assert.equal(getSkill(lib, HERMES, { id: "hermes-memory" }, PUBLISHED).body.source, "hermes-live");
});

test("versions with published skills: every version newest first with changelog, published_at and sha256", () => {
  const lib = fixture();
  const v = listSkillVersions(lib, HERMES, "venstudio-render-pipeline", PUBLISHED).body as Record<string, any>;
  assert.equal(v.source, "hermes-published");
  assert.deepEqual(v.versions.map((x: any) => x.version), ["1.1.0", "1.0.0"]);
  assert.equal(v.versions[0].current, true);
  assert.equal(v.versions[1].current, false);
  assert.equal(v.versions[1].changelog, "changes in 1.0.0");
  assert.equal(v.versions[1].published_at, "2026-12-01T00:00:00.000Z");
  assert.equal(v.versions[1].sha256, PUBLISHED[0]!.sha256);
  assert.equal(typeof v.untrusted, "string");
  assert.equal((listSkillVersions(lib, HERMES, "web-research", PUBLISHED).body as Record<string, any>).also_listed_by_hermes, true);
  assert.equal(listSkillVersions(lib, HERMES, "breakdown", PUBLISHED).body.source, "library");
  assert.equal(listSkillVersions(lib, HERMES, "hermes-memory", PUBLISHED).body.content_available, false);
});

test("pins: source hermes-published survives pinOf, the line and mergePins", () => {
  const p = pinOf(PUBLISHED[1]!, "hermes-published");
  assert.equal(p.source, "hermes-published");
  assert.match(pinLine(p), /\(hermes-published\)$/);
  const merged = mergePins([p, { id: "breakdown", version: "1.0.0", sha256: "ab", source: "library" }, { id: "graph", version: "1.0.0", sha256: "cd", source: null }]);
  assert.deepEqual(merged.map((x) => x.source), ["hermes-published", "library", "library"]);
});

test("published lists: latest per id with counts, every version of one id, arguments", () => {
  assert.deepEqual(latestPublished(PUBLISHED).map((x) => `${x.latest.id}@${x.latest.version}x${x.versions}`), ["venstudio-render-pipeline@1.1.0x2", "web-research@2.0.0x1"]);
  const all = publishedListBody(PUBLISHED, { limit: 50 }) as Record<string, any>;
  assert.equal(all.count, 2);
  assert.equal(all.skills[0].latest.version, "1.1.0");
  assert.equal(JSON.stringify(all).includes("# new"), false);
  const one = publishedListBody(PUBLISHED, { id: "venstudio-render-pipeline", limit: 50 }) as Record<string, any>;
  assert.deepEqual(one.versions.map((x: any) => x.version), ["1.1.0", "1.0.0"]);
  assert.equal((publishedListBody(PUBLISHED, { id: "nothing-here", limit: 5 }) as Record<string, any>).count, 0);
  assert.deepEqual(validatePublishedListArgs({}), { ok: true, value: { limit: 50 } });
  assert.deepEqual(validatePublishedListArgs({ id: "web-research", limit: 999 }), { ok: true, value: { id: "web-research", limit: 100 } });
  assert.equal(validatePublishedListArgs({ nope: 1 }).ok, false);
});

test("skill context refs accept a published pre-release version and carry the published pin", () => {
  assert.deepEqual(parseContextRef("skill:venstudio-render-pipeline@1.2.0-beta.1"), { ok: true, value: { kind: "skill", skillId: "venstudio-render-pipeline", version: "1.2.0-beta.1" } });
  const pin = { id: "venstudio-render-pipeline", version: "1.1.0", sha256: "ab".repeat(32), source: "hermes-published" as const };
  const base: FacadeContextInput = {
    task: { code: "MU-0002", type: "general", objective: "o", permissions: { readRun: true, writeArtifacts: false, requestRender: false, externalActions: false } },
    thread: { objective: "o", summary: "", decisions: [], openQuestions: [], contextVersion: 0, contextHash: null },
    run: null,
    refs: [{ ref: "skill:venstudio-render-pipeline@1.1.0", skill: pin }],
    answers: [],
  };
  const ctx = JSON.parse(buildFacadeContext(base).files.find((f) => f.name === "CONTEXT.json")!.text);
  assert.deepEqual(ctx.pinned_skills, [pin]);
});

test("published versions go by semver, not by publish time: a 1.0.1 hotfix after 2.0.0 does not replace it (review v1)", () => {
  const vs = [pub("web-tool", "2.0.0", "2026-12-01T00:00:00Z"), pub("web-tool", "1.0.1", "2026-12-02T00:00:00Z"), pub("web-tool", "2.1.0-beta.2", "2026-12-03T00:00:00Z"), pub("web-tool", "2.1.0-beta.10", "2026-12-04T00:00:00Z")];
  assert.deepEqual(publishedVersionsOf(vs, "web-tool").map((p) => p.version), ["2.1.0-beta.10", "2.1.0-beta.2", "2.0.0", "1.0.1"]);
  assert.ok(compareSemver("2.1.0", "2.1.0-beta.10") > 0, "a release is above its pre-releases");
  assert.ok(compareSemver("1.10.0", "1.9.0") > 0, "numbers by value");
  // Auto versions have no semver order of their own: newest publish first, and below any numbered version.
  const auto = [pub("web-tool", "0.0.0-sha.aaaaaaaaaaaa", "2026-12-05T00:00:00Z"), pub("web-tool", "0.0.0-sha.000000000000", "2026-12-06T00:00:00Z"), pub("web-tool", "1.0.0", "2026-12-01T00:00:00Z")];
  assert.deepEqual(publishedVersionsOf(auto, "web-tool").map((p) => p.version), ["1.0.0", "0.0.0-sha.000000000000", "0.0.0-sha.aaaaaaaaaaaa"]);
  assert.equal(compareSemver("not-semver", "1.0.0"), 0);
});

test("skills_published_list marks an id the studio library added later as shadowed (review v1)", () => {
  const library = { commit: null, skills: [{ id: "web-research" }] } as unknown as Parameters<typeof publishIdClash>[0];
  const all = publishedListBody(PUBLISHED, { limit: 50 }, library) as Record<string, any>;
  const byId = Object.fromEntries(all.skills.map((x: any) => [x.id, x]));
  assert.equal(byId["web-research"].shadowed_by_library, true);
  assert.match(byId["web-research"].shadow_note, /library/);
  assert.equal("shadowed_by_library" in byId["venstudio-render-pipeline"], false);
  const one = publishedListBody(PUBLISHED, { id: "web-research", limit: 5 }, library) as Record<string, any>;
  assert.equal(one.shadowed_by_library, true);
  assert.equal("shadowed_by_library" in (publishedListBody(PUBLISHED, { id: "web-research", limit: 5 }) as Record<string, any>), false);
});
