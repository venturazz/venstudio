import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync,rmSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {scan,exportCandidate,promote,denied,referencedRoots} from './hermes-asset-export.mjs';

const WORKER='11111111-1111-4111-8111-111111111111';
function fixture(){
  const home=mkdtempSync(join(tmpdir(),'hae-'));
  const kit=join(home,'robloxkit','assets_lib');
  mkdirSync(join(kit,'models'),{recursive:true});mkdirSync(join(kit,'frames'),{recursive:true});
  writeFileSync(join(kit,'models','hero.glb'),'glb-hero');writeFileSync(join(kit,'tile.png'),'png-tile');
  writeFileSync(join(kit,'frames','f0001.png'),'generated');writeFileSync(join(kit,'notes.txt'),'not an asset');
  writeFileSync(join(kit,'LICENSE'),'CC0');
  mkdirSync(join(home,'.cache','ms-playwright'),{recursive:true});writeFileSync(join(home,'.cache','ms-playwright','icon.png'),'x');
  mkdirSync(join(home,'empty-kit'),{recursive:true});writeFileSync(join(home,'empty-kit','a.txt'),'x');
  const skills=join(home,'skills'),skill=join(skills,'creative','roblox-kit');mkdirSync(skill,{recursive:true});
  writeFileSync(join(skill,'SKILL.md'),`---\nname: roblox-kit\ndescription: test\n---\nUse ${kit}/ models. Chromium at ${home}/.cache/ms-playwright/. Empty ${home}/empty-kit.\n`);
  const artifact=join(home,'artifacts');
  return {home,kit,skills,artifact};
}

test('scan classifies referenced roots without hashing or copying', () => {
  const f=fixture();
  try{
    const rows=scan(f.skills,f.home);
    const by=Object.fromEntries(rows.map(r=>[r.root.slice(f.home.length),r]));
    assert.equal(by['/robloxkit/assets_lib'].status,'candidate');
    assert.equal(by['/robloxkit/assets_lib'].files,2);
    assert.deepEqual(by['/robloxkit/assets_lib'].license,['LICENSE']);
    assert.equal(by['/.cache/ms-playwright'].status,'denied');
    assert.equal(by['/empty-kit'].status,'no-assets');
    assert.equal(existsSync(f.artifact),false);
    assert.equal(denied(join(f.home,'..','etc'),f.home),true);
  }finally{rmSync(f.home,{recursive:true,force:true});}
});

test('export writes a review-required candidate with verified content-addressed blobs and reuses it', () => {
  const f=fixture();
  try{
    const first=exportCandidate({skillsRoot:f.skills,skill:'roblox-kit',root:f.kit,artifact:f.artifact,home:f.home,now:()=>'T'});
    assert.equal(first.copied,2);assert.equal(first.reused,false);
    const c=JSON.parse(readFileSync(first.candidate,'utf8'));
    assert.equal(c.status,'review-required');
    assert.deepEqual(Object.keys(c.files).sort(),['models/hero.glb','tile.png']);
    for(const id of Object.values(c.files))assert.ok(existsSync(join(f.artifact,'large-assets','staging','blobs',id)));
    assert.equal(existsSync(join(f.artifact,'large-assets','approved')),false,'export never approves');
    const again=exportCandidate({skillsRoot:f.skills,skill:'roblox-kit',root:f.kit,artifact:f.artifact,home:f.home});
    assert.equal(again.reused,true);assert.equal(again.candidate,first.candidate);
  }finally{rmSync(f.home,{recursive:true,force:true});}
});

test('export refuses unreferenced, denied and symlinked roots', () => {
  const f=fixture();
  try{
    const other=join(f.home,'voxel-plane');mkdirSync(other);writeFileSync(join(other,'a.png'),'x');
    const go=root=>exportCandidate({skillsRoot:f.skills,skill:'roblox-kit',root,artifact:f.artifact,home:f.home});
    assert.throws(()=>go(other),/not referenced/);
    assert.throws(()=>go(join(f.home,'.cache','ms-playwright')),/tooling/);
    assert.throws(()=>exportCandidate({skillsRoot:f.skills,skill:'missing',root:f.kit,artifact:f.artifact,home:f.home}),/not found/);
    const link=join(f.home,'linked');symlinkSync(f.kit,link);
    writeFileSync(join(f.skills,'creative','roblox-kit','SKILL.md'),`---\nname: roblox-kit\ndescription: t\n---\n${link}\n`);
    assert.deepEqual(referencedRoots(join(f.skills,'creative','roblox-kit'),f.home),[]);
  }finally{rmSync(f.home,{recursive:true,force:true});}
});

test('promote needs an explicit matching review and re-verifies every staged blob', () => {
  const f=fixture();
  try{
    const {candidate,sha256}=exportCandidate({skillsRoot:f.skills,skill:'roblox-kit',root:f.kit,artifact:f.artifact,home:f.home});
    const ok={reviewed:true,redistributable:true,sha256,kit:'roblox-actors',version:'1.0.0'};
    const go=(review,worker=WORKER)=>promote({candidate,review,artifact:f.artifact,worker});
    assert.throws(()=>go({...ok,reviewed:false}),/approval/);
    assert.throws(()=>go({...ok,redistributable:undefined}),/approval/);
    assert.throws(()=>go({...ok,sha256:'0'.repeat(64)}),/approval/);
    assert.throws(()=>go({...ok,version:'1.0'}),/semver/);
    assert.throws(()=>go({...ok,include:['../secret.png']}),/Unapproved/);
    assert.throws(()=>go(ok,'not-a-worker'),/UUID/);
    const c=JSON.parse(readFileSync(candidate,'utf8'));
    const blob=join(f.artifact,'large-assets','staging','blobs',c.files['tile.png']);
    writeFileSync(blob,'tampered');
    assert.throws(()=>go(ok),/changed/);
    assert.equal(existsSync(join(f.artifact,'large-assets','approved',WORKER+'.json')),false);
    assert.equal(existsSync(join(f.artifact,'large-assets','blobs',c.files['models/hero.glb'])),false,'a refused review copies nothing');
    writeFileSync(blob,'png-tile');
    const r=go({...ok,include:['models/hero.glb']});
    assert.equal(r.files,1);assert.equal(r.copied,1);
    const m=JSON.parse(readFileSync(join(f.artifact,'large-assets','approved',WORKER+'.json'),'utf8'));
    assert.deepEqual(m,{kit:'roblox-actors',version:'1.0.0',files:{'models/hero.glb':c.files['models/hero.glb']}});
    assert.equal(go(ok).copied,1,'already distributed blobs are reused');
  }finally{rmSync(f.home,{recursive:true,force:true});}
});
