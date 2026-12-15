// Exercise the real portal serializer and standalone worker against the complete vendored snapshot.
import {readFileSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import assert from 'node:assert/strict';
import {agentSkillsBundle,agentSkillsText} from '../apps/portal/lib/agent-skills.ts';
import {packsIndex,packsIndexText} from '../apps/portal/lib/style-packs-index.ts';
import {resolveAssets} from '../apps/portal/lib/studio/asset-registry.ts';
import {installPacksIndex,installAgentSkills,verifyRegistry,installedAgentSkills,agentKitDir,renderDigestOf} from '../apps/worker/venstudio-worker.ts';
import {createHash} from 'node:crypto';
const root=new URL('../styles/',import.meta.url);
const index=JSON.parse(readFileSync(new URL('lock.json',root)));
const home=mkdtempSync(join(tmpdir(),'registry-audit-'));
const commit=index.source.commit;
function files(entry,dir){
  const map=new Map();
  for(const [path,expected] of Object.entries(entry.files)){
    assert(!path.split('/').includes('..'));
    const data=readFileSync(new URL(`${dir}/${entry.id}/${path}`,root));
    assert.equal(createHash('sha256').update(data).digest('hex'),expected,path);
    map.set(path,data);
  }
  assert.equal(renderDigestOf(entry.files),entry.sha256);
  return {...entry,files:map};
}
try{
 const packs=index.packs.map(p=>{
   const style=JSON.parse(files(p,'packs').files.get('style.json'));
   return {...p,minWorkerVersion:style.minWorkerVersion??'0.0.0'};
 });
 const bundle=agentSkillsBundle({commit,kits:index.kits.map(k=>files(k,'skills/kits')),skills:index.skills.map(s=>files(s,`skills/${s.status}`))});
 await installPacksIndex(home,Buffer.from(packsIndexText(packsIndex({commit,packs}))));
 await installAgentSkills(home,Buffer.from(agentSkillsText(bundle)));
 const installed=await installedAgentSkills(home);
 assert.equal(installed.length,index.skills.length);
 const contracts=packs.map(p=>resolveAssets(index,p.id,p.version));
 for(const c of contracts)await verifyRegistry(home,c,c.pack.id);
 const shared=contracts.find(c=>c.skills.some(s=>s.kit));
 if(shared){
   const k=bundle.kits.find(k=>k.id===shared.skills.find(s=>s.kit).kit.id);
   writeFileSync(join(agentKitDir(home,k.id),k.files[0].path),'changed');
   await assert.rejects(verifyRegistry(home,shared),/mismatch/);
 }
 console.log(JSON.stringify({commit,packs:contracts.length,linked:contracts.filter(c=>c.skills.length).length,skills:installed.length,kits:bundle.kits.length,tamperTest:!!shared}));
}finally{rmSync(home,{recursive:true,force:true})}
