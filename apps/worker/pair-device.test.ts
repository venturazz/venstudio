import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pairDevice } from "./venstudio-worker.ts";

/**
 * Device approval, from the machine's side: the secret stays here, the owner's decision is what buys a token, and the
 * failure modes are the three an owner will actually hit — a denial, an expiry, and a portal that hiccups.
 */
const homes: string[] = [];
function home() {
  const h = mkdtempSync(path.join(tmpdir(), "vs-pair-"));
  homes.push(h);
  return h;
}

const start = (over: Record<string, unknown> = {}) => ({
  deviceCode: "dev-secret-0123456789abcdef",
  userCode: "WDJB-MJHT",
  verifyUrl: "https://studio.example.com/pair?c=WDJB-MJHT",
  expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
  intervalSec: 5,
  ...over,
});

type Answer = { status?: number; body: unknown; inspect?: () => void };
const calls: Array<{ url: string; body: Record<string, unknown> | null }> = [];

function stubFetch(answers: Answer[]) {
  const original = globalThis.fetch;
  calls.length = 0;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    calls.push({ url, body });
    const next = answers.shift();
    if (!next) throw new Error(`unexpected fetch: ${url}`);
    next.inspect?.();
    return new Response(JSON.stringify(next.body), {
      status: next.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

function captureConsole() {
  const lines: string[] = [];
  const log = console.log;
  console.log = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
  return { lines, restore: () => void (console.log = log) };
}

test("the machine keeps the secret, prints only what is safe, and enrolls when the owner approves", async () => {
  const h = home();
  const out = captureConsole();
  const pairingFile = path.join(h, "app", "pair.json");
  const restore = stubFetch([
    { body: start() },
    {
      body: { status: "pending" },
      // The device code lives on disk, private, while the wait is open — and the machine polls with it, not with the
      // code the owner sees.
      inspect: () => {
        assert.equal(statSync(pairingFile).mode & 0o777, 0o600, "the device code is 0600");
        assert.equal(JSON.parse(readFileSync(pairingFile, "utf8")).deviceCode, "dev-secret-0123456789abcdef");
      },
    },
    { body: { status: "paired", workerId: "w-1", token: "tok-1", name: "Muse 01" } },
  ]);
  try {
    const r = await pairDevice({ home: h, portal: "https://studio.example.com/", name: "Muse 01", pollMs: 1 });
    assert.deepEqual(r, { workerId: "w-1", name: "Muse 01" });
  } finally {
    restore();
    out.restore();
  }

  const printed = out.lines.join("\n");
  assert.match(printed, /https:\/\/studio\.example\.com\/pair\?c=WDJB-MJHT/, "the owner gets a link to tap");
  assert.match(printed, /enter WDJB-MJHT/, "and a code to type if the link is awkward");
  assert.doesNotMatch(printed, /dev-secret/, "the device code is never printed: that is the whole point");

  const cfg = JSON.parse(readFileSync(path.join(h, "config.json"), "utf8"));
  assert.deepEqual(cfg, { portalUrl: "https://studio.example.com", token: "tok-1", workerId: "w-1", name: "Muse 01" });
  assert.equal(existsSync(pairingFile), false, "a spent device code does not stay on disk");

  assert.equal(calls[0].url, "https://studio.example.com/api/worker/pair/start");
  assert.equal(calls[0].body?.name, "Muse 01");
  assert.equal(calls[0].body?.host, "muse");
  assert.equal(calls[1].body?.deviceCode, "dev-secret-0123456789abcdef", "the poll carries the secret");
  assert.ok(!JSON.stringify(calls[1].body).includes("WDJB-MJHT"), "and never the code the owner read");
});

test("a denial ends the wait without a token and without leaving the code behind", async () => {
  const h = home();
  const restore = stubFetch([{ body: start() }, { body: { status: "denied" } }]);
  try {
    await assert.rejects(pairDevice({ home: h, portal: "https://p.example.com", name: "Muse 02", pollMs: 1 }), /denied this pairing/);
  } finally {
    restore();
  }
  assert.equal(existsSync(path.join(h, "config.json")), false, "a denied machine is not enrolled");
  assert.equal(existsSync(path.join(h, "app", "pair.json")), false);
});

test("an expired request stops on its own, with the instruction the owner needs", async () => {
  const h = home();
  const restore = stubFetch([{ body: start({ expiresAt: new Date(Date.now() - 1000).toISOString() }) }]);
  try {
    await assert.rejects(pairDevice({ home: h, portal: "https://p.example.com", name: "Muse 03", pollMs: 1 }), /run pair again/);
  } finally {
    restore();
  }
  assert.equal(existsSync(path.join(h, "app", "pair.json")), false);
});

test("a portal that hiccups is waited out, not treated as a decision", async () => {
  const h = home();
  const restore = stubFetch([{ body: start() }, { status: 503, body: { error: "down" } }, { body: { status: "paired", workerId: "w-9", token: "t-9", name: "Muse 04" } }]);
  try {
    const r = await pairDevice({ home: h, portal: "https://p.example.com", name: "Muse 04", pollMs: 1 });
    assert.equal(r.workerId, "w-9");
  } finally {
    restore();
  }
});

test("a machine that is already enrolled is not paired twice", async () => {
  const h = home();
  writeFileSync(path.join(h, "config.json"), JSON.stringify({ portalUrl: "https://p.example.com", token: "old", workerId: "w-old", name: "old" }));
  const restore = stubFetch([]);
  try {
    await assert.rejects(pairDevice({ home: h, portal: "https://p.example.com", name: "Muse 05" }), /already enrolled as old/);
  } finally {
    restore();
  }
  assert.equal(calls.length, 0, "nothing was asked of the portal");
});

test("a pairing that cannot be started is reported with the portal's own words", async () => {
  const h = home();
  const restore = stubFetch([{ status: 429, body: { error: "Too many pairing requests from here." } }]);
  try {
    await assert.rejects(pairDevice({ home: h, portal: "https://p.example.com", name: "Muse 06" }), /HTTP 429.*Too many/s);
  } finally {
    restore();
  }
});

process.on("exit", () => {
  for (const h of homes) rmSync(h, { recursive: true, force: true });
});