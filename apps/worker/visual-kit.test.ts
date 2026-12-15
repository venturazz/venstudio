import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, cp, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import * as worker from "./venstudio-worker.ts";
import { CELL } from "../portal/lib/studio/visual-contract.ts";
test("preview and render require matching capability, contract and no page override",()=>{
  assert.doesNotThrow(()=>worker.checkVisualRoute("visual-cell-v1", CELL, false));
  assert.doesNotThrow(()=>worker.checkVisualRoute("html-capture", undefined, true));
  assert.throws(()=>worker.checkVisualRoute("visual-cell-v1", undefined, false));
  assert.throws(()=>worker.checkVisualRoute("html-capture", CELL, false));
  assert.throws(()=>worker.checkVisualRoute("visual-cell-v1", CELL, true));
});
test("registry check rejects missing or stale installed packs even at identical versions",async()=>{
 const dir=await mkdtemp(join(tmpdir(),"registry-"));
 try {
  const pack={id:"new-kit",version:"1.0.0",sha256:"a".repeat(64),engine:"html-capture",composition:null,minWorkerVersion:"0.1.0"};
  const lock={format:1,pack,skills:[]};
  await assert.rejects(worker.verifyRegistry(dir,lock));
  await worker.installPacksIndex(dir,Buffer.from(JSON.stringify({format:1,packs:[pack]})));
  await worker.verifyRegistry(dir,lock);
  await assert.rejects(worker.verifyRegistry(dir,{...lock,pack:{...pack,sha256:"b".repeat(64)}}));
  await assert.rejects(worker.verifyRegistry(dir,lock,"other-pack"));
  await worker.verifyRegistry(dir,undefined);
 } finally {await rm(dir,{recursive:true,force:true})}
});
const source = new URL("../../styles/packs/blocky-story/render/",import.meta.url);
test("cell contract: real kit, no substitutions or changed face data",async()=>{
  assert.equal(typeof worker.stageLockedScene,"function");
  const dir = await mkdtemp(join(tmpdir(),"cell-"));
  try {
    const pack={dir:join(dir,"pack"),id:"blocky-story",version:"0.1.2",sha256:"3c59200116b8a9f7fff526ad95ca66b7efa6f896c5d7156dbf30a3091fb33a11",drawsCaptions:true};
    await cp(source,pack.dir,{recursive:true});
    const contract=CELL;
    const root=await worker.stageLockedScene(dir,pack,contract);
    assert.match(await readFile(join(root,"index.html"),"utf8"),/preloadFaces/);
    for(const bad of [{pack:"voxel-story"},{cast:2},{version:"9"},{scene:"plaza"},{sha256:"0".repeat(64)}])
      await assert.rejects(worker.stageLockedScene(dir,pack,{...contract,...bad}));
    await writeFile(join(pack.dir,"assets/faces-0.js"),"changed");
    await assert.rejects(worker.stageLockedScene(dir,pack,contract),/digest/);
  } finally { await rm(dir,{recursive:true,force:true}); }
});
