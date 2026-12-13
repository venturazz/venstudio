/**
 * Worker 0.23.1: what Muse_01's rolled-back v0.23.0 update needed.
 *
 * - A failed self-test names its exit code or signal, the time, the output sizes, the timeout and the staged file.
 * - `selftest` prints one JSON line even when it is stopped by a signal or a probe crashes.
 * - A self-test that fails while the worker's own run is being stopped is not recorded as a failed release.
 * - An environment refused because the worker runs as root is "unsupported": skipped, not retried, packs not advertised.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import {
  ENV_ROOT_REFUSAL,
  ENV_UNSUPPORTED_ROOT,
  PortalClient,
  UPDATE_MIN_TIME_LEFT_MS,
  VERSION,
  checkForUpdate,
  envReports,
  migrateEnvState,
  nextEnvToInstall,
  packCapabilitiesFor,
  parseEnvironment,
  parsePacksIndex,
  readUpdateState,
  readyEnvironments,
  recordEnvResult,
  runSelftest,
  selftestExitReason,
  unsupportedStillHolds,
  updatePaths,
  type EnvRecipe,
  type EnvState,
  type InstalledEnvPack,
  type SelftestExit,
  type WorkerConfig,
} from "./venstudio-worker.ts";
import { buildManifest, newSigningKey, releaseOf, signManifest, type ManifestFile } from "../portal/lib/update-manifest.ts";

const WORKER_FILE = fileURLToPath(new URL("./venstudio-worker.ts", import.meta.url));
const sha = (s: string | Uint8Array) => createHash("sha256").update(s).digest("hex");

async function tmp(t: TestContext, name: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), `vs-0231-${name}-`));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("the worker is 0.23.1 or newer (0.24.0 added the skill tools; this file is about 0.23.1's fixes)", () => {
  const [a = 0, b = 0, c = 0] = VERSION.split(".").map(Number);
  assert.ok(a > 0 || b > 23 || (b === 23 && c >= 1), VERSION);
});

// --- the self-test reason -------------------------------------------------------------------------------------------

const exit = (over: Partial<SelftestExit> = {}): SelftestExit => ({
  code: null,
  signal: "SIGTERM",
  elapsedMs: 1802,
  stdoutBytes: 0,
  stderrBytes: 0,
  timedOut: false,
  timeoutMs: 120_000,
  pid: 4242,
  staged: { version: "0.23.1", sha256: "ab".repeat(32) },
  freeMemMb: 512,
  ...over,
});

test("selftestExitReason names the signal, the time, the pid, the output, the timeout and the staged file", () => {
  assert.equal(
    selftestExitReason(exit(), "no output"),
    "the self-test exited with signal SIGTERM (a stop signal: the worker's run was stopped from outside, e.g. by its scheduler, while the self-test ran) after 1.8 s " +
      "(pid 4242; stdout 0 B, stderr 0 B; the 120 s timeout did not fire; staged v0.23.1 sha256 abababababab; 512 MB free): no output",
  );
  assert.match(selftestExitReason(exit({ signal: "SIGKILL" }), "no output"), /signal SIGKILL \(killed by force: out of memory/);
  assert.match(selftestExitReason(exit({ signal: "SIGSEGV" }), "no output"), /signal SIGSEGV \(Node crashed\)/);
  const code = selftestExitReason(exit({ signal: null, code: 1, stdoutBytes: 80, elapsedMs: 450 }), "portal unreachable");
  assert.equal(code, "the self-test exited with code 1 after 0.5 s (pid 4242; stdout 80 B, stderr 0 B; the 120 s timeout did not fire; staged v0.23.1 sha256 abababababab): portal unreachable");
  assert.match(selftestExitReason(exit({ timedOut: true }), "no output"), /the 120 s timeout fired/);
  assert.match(selftestExitReason(exit({ staged: null, pid: null }), "x"), /\(pid \?; stdout 0 B/);
  assert.ok(selftestExitReason(exit(), "y".repeat(1000)).length <= 500, "fits the portal's 500-character detail");
});

test("runSelftest reports the code or the signal, what was printed, and whether its timeout fired", async (t) => {
  const dir = await tmp(t, "selftest");
  const good = path.join(dir, "good.mjs");
  const bad = path.join(dir, "bad.mjs");
  const killed = path.join(dir, "killed.mjs");
  const slow = path.join(dir, "slow.mjs");
  await writeFile(good, 'export const VERSION = "9.0.0";\nconsole.log(JSON.stringify({ ok: true, version: "9.0.0" }));');
  await writeFile(bad, 'console.log(JSON.stringify({ ok: false, version: "9.0.0", reason: "portal unreachable" })); process.exitCode = 1;');
  await writeFile(killed, 'process.kill(process.pid, "SIGTERM");');
  await writeFile(slow, "setTimeout(() => {}, 60_000);");
  const g = await runSelftest(good, dir);
  assert.equal(g.ok, true);
  assert.equal(g.version, "9.0.0");
  assert.equal(g.exit.code, 0);
  assert.deepEqual(g.exit.staged, { version: "9.0.0", sha256: sha(await readFile(good)) });
  const b = await runSelftest(bad, dir);
  assert.equal(b.ok, false);
  assert.match(b.reason, /^the self-test exited with code 1 after \d+\.\d s \(pid \d+; stdout \d+ B, stderr 0 B; the 120 s timeout did not fire; staged v\? sha256 [0-9a-f]{12}\): portal unreachable$/);
  const k = await runSelftest(killed, dir);
  assert.equal(k.ok, false);
  assert.equal(k.exit.signal, "SIGTERM");
  assert.equal(k.exit.code, null);
  assert.equal(k.exit.timedOut, false);
  assert.match(k.reason, /exited with signal SIGTERM .*: no output$/, "Muse_01 saw 'exited with null: no output' here");
  const s = await runSelftest(slow, dir, 300);
  assert.equal(s.ok, false);
  assert.equal(s.exit.timedOut, true);
  assert.match(s.reason, /signal SIGTERM .*the 0 s timeout fired/);
});

// --- the selftest command -------------------------------------------------------------------------------------------

/** A portal that answers /api/health after `delayMs` and the update info at once. */
async function slowPortal(t: TestContext, delayMs: number): Promise<string> {
  const server = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/health") setTimeout(() => res.end('{"ok":true}'), delayMs);
    else if (req.url?.startsWith("/api/worker/update")) res.end('{"keyId":null}');
    else res.writeHead(404).end("{}");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function runCli(args: string[], o: { killAfterMs?: number; env?: NodeJS.ProcessEnv } = {}): Promise<{ code: number | null; signal: string | null; stdout: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--no-warnings", ...args], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...o.env } });
    let stdout = "";
    child.stdout.on("data", (c: Buffer) => (stdout += c.toString("utf8")));
    if (o.killAfterMs !== undefined) setTimeout(() => child.kill("SIGTERM"), o.killAfterMs);
    child.on("close", (code, signal) => resolve({ code, signal, stdout }));
  });
}

test("selftest stopped by SIGTERM still prints one JSON line naming the step, and exits 143", async (t) => {
  const home = await tmp(t, "sigterm");
  const portal = await slowPortal(t, 20_000);
  await writeFile(path.join(home, "config.json"), JSON.stringify({ portalUrl: portal, token: "t", workerId: "w", name: "n" }));
  const r = await runCli([WORKER_FILE, "selftest", "--home", home], { killAfterMs: 1500, env: { HTTPS_PROXY: "", https_proxy: "", HTTP_PROXY: "", http_proxy: "" } });
  const lines = r.stdout.trim().split("\n");
  assert.equal(lines.length, 1, r.stdout);
  const out = JSON.parse(lines[0]) as Record<string, unknown>;
  assert.equal(out.ok, false);
  assert.equal(out.version, VERSION);
  assert.equal(out.signal, "SIGTERM");
  assert.equal(out.step, "checking the portal's health");
  assert.equal(out.reason, "stopped by SIGTERM while checking the portal's health");
  assert.equal(r.code, 143);
});

test("selftest: a probe that throws is named in the JSON line; a passing one prints ok", async (t) => {
  const home = await tmp(t, "probe");
  const portal = await slowPortal(t, 0);
  await writeFile(path.join(home, "config.json"), JSON.stringify({ portalUrl: portal, token: "t", workerId: "w", name: "n" }));
  const script = path.join(home, "probe.ts");
  await writeFile(
    script,
    `import { selftest } from ${JSON.stringify(WORKER_FILE)};\n` +
      `const mode = process.argv[2];\n` +
      `const ok = await selftest(process.argv[3], { detect: async (_h, onProbe) => { onProbe!("html-capture"); if (mode === "throw") throw new Error("chromium went away"); if (mode === "reject") { void Promise.reject(new Error("late rejection")); await new Promise((r) => setTimeout(r, 2000)); } return ["echo"]; } });\n` +
      `if (!ok) process.exitCode = 1;\n`,
  );
  const thrown = await runCli([script, "throw", home]);
  const t1 = JSON.parse(thrown.stdout.trim()) as Record<string, unknown>;
  assert.equal(thrown.code, 1);
  assert.deepEqual([t1.ok, t1.step, t1.probe, t1.reason], [false, "detecting capabilities", "html-capture", "detecting capabilities (probe html-capture): chromium went away"]);
  const rejected = await runCli([script, "reject", home]);
  const t2 = JSON.parse(rejected.stdout.trim()) as Record<string, unknown>;
  assert.equal(rejected.code, 1);
  assert.equal(t2.reason, "detecting capabilities (probe html-capture) crashed: late rejection");
  const passed = await runCli([script, "pass", home]);
  const t3 = JSON.parse(passed.stdout.trim()) as Record<string, unknown>;
  assert.equal(passed.code, 0);
  assert.deepEqual([t3.ok, t3.capabilities, t3.step], [true, ["echo"], undefined]);
});

// --- an interrupted self-test is not a failed release ---------------------------------------------------------------

async function updatePortal(t: TestContext, workerId: string, version: string, body: string) {
  const key = newSigningKey();
  const files: ManifestFile[] = [{ name: "venstudio-worker.ts", sha256: sha(body), bytes: Buffer.byteLength(body) }];
  const reports: Array<{ status: string; detail: string }> = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    req.on("data", (c: Buffer) => (raw += c.toString("utf8")));
    req.on("end", () => {
      if (req.method === "POST" && req.url === "/api/worker/update") {
        const m = signManifest(buildManifest({ keyId: key.keyId, workerId, served: { version, release: releaseOf(version, files), files }, pinnedVersion: null, now: new Date() }), key.privateKey);
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ manifest: m }));
      } else if (req.method === "POST" && req.url === "/api/worker/update/report") {
        reports.push(JSON.parse(raw) as { status: string; detail: string });
        res.writeHead(200, { "content-type": "application/json" }).end("{}");
      } else if (req.url === "/install/venstudio-worker.ts") {
        res.writeHead(200, { "content-length": String(Buffer.byteLength(body)) }).end(body);
      } else res.writeHead(404).end("{}");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, key, reports };
}

test("a self-test that fails while this run is being stopped is not recorded; without a stop, rollback is unchanged", async (t) => {
  const home = await tmp(t, "interrupted");
  const workerId = "11111111-2222-4333-8444-555555555555";
  const body = 'export const VERSION = "9.9.9";\n';
  const portal = await updatePortal(t, workerId, "9.9.9", body);
  const p = updatePaths(home);
  await mkdir(p.app, { recursive: true });
  await writeFile(p.live, "the running worker");
  const cfg: WorkerConfig = { portalUrl: portal.url, token: "t", workerId, name: "n", updateKey: portal.key.publicKey };
  const client = new PortalClient(cfg.portalUrl, cfg.token);
  const killed = async () => ({ ok: false, version: null, reason: "the self-test exited with signal SIGTERM after 1.8 s (...): no output" });

  const first = await checkForUpdate(client, cfg, home, { selftest: killed, stopping: () => true });
  assert.equal(first.restart, false);
  assert.deepEqual((await readUpdateState(home)).failed ?? {}, {}, "an interrupted self-test does not mark the release as failed");
  assert.equal(existsSync(p.nextDir), false, "the staged file is removed");
  assert.equal(portal.reports.length, 0, "nothing is reported as rolled back");

  const second = await checkForUpdate(client, cfg, home, { selftest: killed, stopping: () => false });
  assert.equal(second.restart, false);
  assert.match((await readUpdateState(home)).failed?.[sha(body)] ?? "", /^self-test failed: the self-test exited with signal SIGTERM/);
  assert.equal(portal.reports.at(-1)?.status, "rolled_back");
  assert.equal(await readFile(p.live, "utf8"), "the running worker", "the live file is untouched");
  assert.ok(UPDATE_MIN_TIME_LEFT_MS >= 2 * 60_000, "no update check when less than the self-test's 2 minutes are left");
});

// --- environments refused as root -----------------------------------------------------------------------------------

const RECIPE_RAW = {
  id: "three-svg",
  version: "1.0.0",
  platforms: ["linux-x64", "linux-arm64"],
  hosts: ["github.com"],
  requires: [{ tool: "node", min: "22.18" }],
  steps: [{ download: { url: "https://github.com/o/r/releases/download/v1/tool.tar.gz", sha256: "a".repeat(64), bytes: 10, extract: "tar.gz", stripComponents: 1, to: "lib" } }, { env: { PATH: "lib" } }],
  probe: { argv: ["node", "{envDir}/lib/tool.mjs", "{workDir}"], timeoutSec: 30, exitCode: 0, stdout: "^tool ok" },
  render: { argv: ["node", "{packDir}/render/r.mjs", "{out}"], secondsPerVideoSecond: 5, output: "png-frames", captions: "worker", audio: "worker" },
  licences: [{ tool: "tool", version: "1", licence: "MIT", source: "https://github.com/o/r" }],
};
const RECIPE: EnvRecipe = parseEnvironment(RECIPE_RAW);

const ROOT = { uid: 0, workerId: "muse-01" };

test("a root refusal is recorded as unsupported, never retried for the same uid and worker", () => {
  const recipe = RECIPE;
  const needed = [{ recipe }];
  const s = recordEnvResult({}, recipe, { ok: false, reason: ENV_ROOT_REFUSAL }, 1000, ROOT);
  const e = s["three-svg@1.0.0"];
  assert.deepEqual([e.status, e.detail, e.nextAttemptAt, e.uid, e.workerId], ["unsupported", ENV_UNSUPPORTED_ROOT, 0, 0, "muse-01"]);
  assert.equal(ENV_UNSUPPORTED_ROOT, "refused to install as root; skipped for this worker");
  for (const later of [1000, 6 * 3600_000, 365 * 24 * 3600_000]) assert.equal(nextEnvToInstall(needed, s, later, "linux-x64", undefined, ROOT), null, `not due at ${later}`);
  assert.equal(nextEnvToInstall(needed, s, 2000, "linux-x64", undefined, { uid: 1000, workerId: "muse-01" }), recipe, "another uid: due again");
  assert.equal(nextEnvToInstall(needed, s, 2000, "linux-x64", undefined, { uid: 0, workerId: "muse-02" }), recipe, "another worker: due again");
  const changed = parseEnvironment({ ...RECIPE_RAW, probe: { ...RECIPE_RAW.probe, timeoutSec: 31 } });
  assert.equal(nextEnvToInstall([{ recipe: changed }], s, 2000, "linux-x64", undefined, ROOT), changed, "another recipe: due again");
  assert.equal(unsupportedStillHolds({ uid: 0, workerId: null }, ROOT), true, "an entry without a worker id holds for the same uid");
  // Other failures still back off and retry.
  const other = recordEnvResult({}, recipe, { ok: false, reason: "HTTP 503" }, 1000, ROOT);
  assert.equal(other["three-svg@1.0.0"].status, "failed");
});

test("Muse_01's failed root entries (73 and 86 attempts) migrate to unsupported on load, only for a root worker", () => {
  const recipe = RECIPE;
  const failed = recordEnvResult({}, recipe, { ok: false, reason: "HTTP 503" }, 0, ROOT)["three-svg@1.0.0"];
  const old: EnvState = {
    "three-svg@1.0.0": { ...failed, status: "failed", detail: ENV_ROOT_REFUSAL, attempts: 86, nextAttemptAt: 99 },
    "dafiology-pillow@1.0.0": { ...failed, id: "dafiology-pillow", status: "failed", detail: ENV_ROOT_REFUSAL, attempts: 73, nextAttemptAt: 99 },
    "other@1.0.0": { ...failed, id: "other", status: "failed", detail: "HTTP 503", attempts: 2, nextAttemptAt: 99 },
  };
  const m = migrateEnvState(old, ROOT);
  for (const k of ["three-svg@1.0.0", "dafiology-pillow@1.0.0"]) {
    assert.deepEqual([m[k].status, m[k].detail, m[k].nextAttemptAt, m[k].uid, m[k].workerId], ["unsupported", ENV_UNSUPPORTED_ROOT, 0, 0, "muse-01"], k);
  }
  assert.equal(m["three-svg@1.0.0"].attempts, 86, "the attempt count is kept");
  assert.equal(m["other@1.0.0"].status, "failed", "another failure is left alone");
  assert.equal(nextEnvToInstall([{ recipe }], m, 10_000_000, "linux-x64", undefined, ROOT), null, "stops retrying after the update");
  assert.equal(migrateEnvState(old, { uid: 1000, workerId: "muse-01" }), old, "a non-root worker retries them as before");
  assert.equal(migrateEnvState(m, ROOT), m, "nothing to migrate twice");
});

test("an unsupported environment is reported as unsupported and its packs are never advertised", async (t) => {
  const recipe = RECIPE;
  const home = await tmp(t, "unsupported-home");
  const pack: InstalledEnvPack = { id: "low-poly-shapes", version: "0.1.0", engine: "command", dir: path.join(home, "packs", "x"), recipe };
  const s = recordEnvResult({}, recipe, { ok: false, reason: ENV_ROOT_REFUSAL }, Date.UTC(2026, 11, 13), ROOT);
  const [r] = envReports([{ recipe, packs: [pack] }], s, "linux-x64");
  assert.deepEqual([r.status, r.detail, r.packs], ["unsupported", ENV_UNSUPPORTED_ROOT, ["low-poly-shapes@0.1.0"]]);
  assert.deepEqual([...(await readyEnvironments(home, [pack], s))], [], "never ready");
  const index = parsePacksIndex({
    format: 1,
    commit: null,
    packs: [{ id: "low-poly-shapes", version: "0.1.0", status: "draft", engine: "command", minWorkerVersion: "0.12.0", composition: null, sha256: "a".repeat(64), environment: "three-svg@1.0.0" }],
  });
  assert.deepEqual(packCapabilitiesFor(index, ["ffmpeg", "command"], [], VERSION, [], []), [], "no pack:low-poly-shapes without its environment");
});
