import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,mkdirSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {scan,stage,assetManifest,syncAssets} from './hermes-candidates.mjs';
test('external assets: pin manifest, reuse unchanged blobs, repair corruption, refuse replacement',()=>{
 const root=mkdtempSync(join(tmpdir(),'external-'));
 try {
  const dir=join(root,'kit'),dest=join(root,'cache');mkdirSync(dir);
  writeFileSync(join(dir,'a.glb'),'one');writeFileSync(join(dir,'b.glb'),'two');
  const pin=assetManifest(dir);
  assert.equal(syncAssets(dir,dest,pin.sha256).copied,2);
  assert.equal(syncAssets(dir,dest,pin.sha256).copied,0);
  writeFileSync(join(dest,pin.files['a.glb']),'bad');
  assert.equal(syncAssets(dir,dest,pin.sha256).copied,1);
  writeFileSync(join(dir,'a.glb'),'new');
  assert.throws(()=>syncAssets(dir,dest,pin.sha256),/changed/);
  assert.equal(syncAssets(dir,dest,assetManifest(dir).sha256).copied,1);
 }finally{rmSync(root,{recursive:true,force:true})}
});
test('discover future skills, track only approved file paths, reject unsafe files',()=>{
 const root=mkdtempSync(join(tmpdir(),'skills-'));
 try{
 const base=join(root,'creative','new-kit');mkdirSync(join(base,'assets'),{recursive:true});
 writeFileSync(join(base,'SKILL.md'),'---\nname: new-kit\n---\nhello');
 writeFileSync(join(base,'.env'),'do not export');writeFileSync(join(base,'assets/a.png'),'a');
 symlinkSync(join(base,'.env'),join(base,'assets/link.png'));
 const first=scan(root);assert.equal(first.length,1);assert.deepEqual(Object.keys(first[0].files),['SKILL.md','assets/a.png']);
 const approval={...first[0],reviewed:true,redistributable:true,include:['SKILL.md','assets/a.png'],version:'1.0.0',description:'Test kit',packs:[],requires:[],source:{repo:'https://github.com/example/fixture',commit:'1'.repeat(40),path:'creative/new-kit',licence:'MIT',copyright:'Test'}};
 const out=join(root,'.out'),index={kits:[],packs:[]};
 const build=opts=>stage(root,{...approval,...opts},out,index);
 assert.throws(()=>build({reviewed:false}),/approval/);
 assert.throws(()=>build({include:['SKILL.md','.env']}),/Unapproved/);
 assert.throws(()=>build({kit:'missing'}),/kit/);
 assert.equal(build({}),join(out,'new-kit'));
 assert.throws(()=>build({}),/EEXIST/);
 writeFileSync(join(base,'assets/a.png'),'b');assert.throws(()=>build({}),/changed source/);assert.notEqual(scan(root)[0].sha256,first[0].sha256);
 assert.equal(JSON.stringify(first).includes('hello'),false);
 writeFileSync(join(base,'SKILL.md'),'---\nname: new-kit\n---\nload /opt/data/kit/models');
 const external=scan(root)[0];assert.equal(external.externalPaths,true);
 assert.throws(()=>build({sha256:external.sha256}),/External/);
 }finally{rmSync(root,{recursive:true,force:true})}
});
