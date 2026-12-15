import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {resolveAssets, readAssets, assertAssets} from "./asset-registry.ts";
const index=JSON.parse(readFileSync(new URL("../../../../styles/lock.json",import.meta.url),"utf8"));
test("every pack resolves; every declared skill and shared kit stays pinned",()=>{
 for(const p of index.packs){
  const a=resolveAssets(index,p.id,p.version);
  assert.equal(a.pack.sha256,p.sha256);
  assert.deepEqual(a.skills.map(s=>s.id),index.skills.filter((s:{packs:string[]})=>s.packs.includes(p.id)).map((s:{id:string})=>s.id).sort());
  assertAssets(a,readAssets(JSON.parse(JSON.stringify(a))));
 }
});
test("new skills need no new worker code; missing kit, changed digest or wrong pack fail closed",()=>{
 const ix=structuredClone(index),p=ix.packs[0];
 ix.skills.push({...ix.skills[0],id:"new-skill",packs:[p.id]});
 const a=resolveAssets(ix,p.id,p.version);
 assert.ok(a.skills.some(s=>s.id==="new-skill"));
 assert.throws(()=>resolveAssets(ix,p.id,"99.0.0"));
 ix.kits[0].sha256="b".repeat(64);
 assert.throws(()=>assertAssets(a,resolveAssets(ix,p.id,p.version)));
 ix.kits=[];assert.throws(()=>resolveAssets(ix,p.id,p.version));
 assert.throws(()=>readAssets({...a,pack:{...a.pack,sha256:"bad"}}));
});
