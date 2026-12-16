import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import * as w from "./venstudio-worker.ts";

test("Full Agent persists across starts, opt-out wins and a repair preserves enrollment", async () => {
  const home = await mkdtemp(join(tmpdir(), "profile-"));
  try {
    const config = JSON.stringify({portalUrl:"https://example.invalid", token:"fixture"});
    await writeFile(join(home,"config.json"), config);
    assert.equal(typeof w.agentProfileEnabled, "function");
    assert.equal(await w.agentProfileEnabled(home, "hold", undefined), false);
    await assert.rejects(w.main(["profile","--home",home,"--set","muse-full"]));
    // The flag is a claim about a state, so the worker checks the state too: a direct `profile set` is held to the same
    // standard the installer is, and no hook file means no muse-full however the flag arrived.
    await assert.rejects(w.main(["profile","--home",home,"--set","muse-full","--inbox-confirmed"]), /No venstudio-inbox hook/);
    await mkdir(join(home,"agent-hooks"),{recursive:true});
    await writeFile(join(home,"agent-hooks","venstudio-inbox.sh"),"#!/bin/sh\nexit 0\n");
    for (let i=0; i<2; i++) await w.main(["profile","--home",home,"--set","muse-full","--inbox-confirmed"]);
    assert.equal(await w.agentProfileEnabled(home, "hold", undefined), true);
    assert.equal(await w.agentProfileEnabled(home, "hold", "0"), false);
    assert.equal(await w.agentProfileEnabled(home, "daemon", undefined), false);
    assert.equal(await w.agentProfileEnabled(home, "tick", undefined), false);
    assert.equal(await readFile(join(home,"config.json"),"utf8"), config);
    await w.main(["profile","--home",home,"--set","standard"]);
    assert.equal(await w.agentProfileEnabled(home,"hold",undefined),false);
    assert.equal(await w.agentProfileEnabled(home,"hold","1"),true);
  } finally { await rm(home,{recursive:true,force:true}); }
});

test("installer refuses agent profile outside hold or without explicit inbox confirmation before network", () => {
  for (const args of [["--mode","daemon","--inbox-confirmed"],["--mode","hold"]]) {
    const p=spawnSync("bash",["install.sh","--profile","muse-full",...args],{cwd:import.meta.dirname, encoding:"utf8"});
    assert.match(p.stderr,/requires --mode hold and --inbox-confirmed/);
    assert.equal(p.status,2);
  }
});

test("readAgentStatus reports the profile file, the environment override and the effective decision", async () => {
  const home = await mkdtemp(join(tmpdir(), "agent-status-"));
  try {
    // No profile file: nothing to report, off, and no override.
    assert.deepEqual(await w.readAgentStatus(home, "hold", undefined), { profile: null, override: null, enabled: false });
    await writeFile(join(home, "agent-profile"), "muse-full\n");
    assert.deepEqual(await w.readAgentStatus(home, "hold", undefined), { profile: "muse-full", override: null, enabled: true });
    // An override, even "0", wins and is named in the report.
    assert.deepEqual(await w.readAgentStatus(home, "hold", "0"), { profile: "muse-full", override: "0", enabled: false });
    // Not hold: off, but the profile and the override are still reported so the portal can explain why.
    assert.deepEqual(await w.readAgentStatus(home, "tick", undefined), { profile: "muse-full", override: null, enabled: false });
    await writeFile(join(home, "agent-profile"), "standard\n");
    assert.deepEqual(await w.readAgentStatus(home, "hold", undefined), { profile: "standard", override: null, enabled: false });
    await writeFile(join(home, "agent-profile"), "garbage\n");
    assert.deepEqual(await w.readAgentStatus(home, "hold", undefined), { profile: null, override: null, enabled: false });
  } finally { await rm(home,{recursive:true,force:true}); }
});
