import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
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
