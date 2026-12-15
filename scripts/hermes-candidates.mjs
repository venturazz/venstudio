// Local only: no uploader, shell invocation, automatic approval or script execution.
import {createHash} from 'node:crypto';
import {existsSync,renameSync,readdirSync,readFileSync,lstatSync,mkdirSync,writeFileSync,rmSync,realpathSync} from 'node:fs';
import {join,resolve,dirname,relative,sep} from 'node:path';
import {pathToFileURL} from 'node:url';
import {skillMdName,validateSkillDir} from '../styles/tools/skills.mjs';
const hash=b=>createHash('sha256').update(b).digest('hex');
const digest=files=>hash(Object.keys(files).sort().map(p=>`${p}\0${files[p]}\n`).join(''));
const allowed=/^(SKILL\.md|(?:references|templates|assets|scripts)\/(?:[a-zA-Z0-9_@+-][a-zA-Z0-9_@+.-]*\/)*[a-zA-Z0-9_@+-][a-zA-Z0-9_@+.-]*\.(?:md|txt|js|mjs|ts|py|html|css|json|png|webp|jpe?g|woff2?|glb|wav|mp3))$/;
function entries(dir){return readdirSync(dir,{withFileTypes:true}).filter(e=>!e.name.startsWith('.')&&!e.isSymbolicLink()&&!['node_modules','__pycache__','venv'].includes(e.name)).sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0);}
// Large visual dependencies are inventoried independently of the small agent skill bundle.
export function assetManifest(root){
  const files={};let bytes=0;
  function visit(dir){
    for(const e of entries(dir)){
      const file=join(dir,e.name);
      if(e.isDirectory()){visit(file);continue;}
      if(!e.isFile()||! /\.(glb|png|jpe?g|webp|woff2?|wav|mp3)$/i.test(e.name))continue;
      const rel=relative(root,file).split(sep).join('/');
      if(!allowed.test('assets/'+rel))throw Error('Unsupported asset name');
      const data=readFileSync(file);files[rel]=hash(data);bytes+=data.length;
    }
  }
  visit(root);
  if(!Object.keys(files).length)throw Error('Empty asset selection');
  return {format:1,bytes,files,sha256:digest(files)};
}
export function syncAssets(root,dest,expected){
  const plan=assetManifest(root);
  if(plan.sha256!==expected)throw Error('Asset source changed');
  mkdirSync(dest,{mode:0o700,recursive:true});
  let copied=0;
  for(const [rel,id] of Object.entries(plan.files)){
    const target=join(dest,id);
    if(existsSync(target)&&lstatSync(target).isFile()&&hash(readFileSync(target))===id)continue;
    const data=readFileSync(join(root,rel));if(hash(data)!==id)throw Error('Asset changed during sync');
    const temp=target+'.'+process.pid+'.part';
    writeFileSync(temp,data,{flag:'wx',mode:0o600});
    try{
      if(hash(readFileSync(temp))!==id)throw Error('Cache verification failed');
      renameSync(temp,target);copied++;
    }finally{rmSync(temp,{force:true});}
  }
  return {sha256:expected,copied};
}
export function scan(root){
  const rows=[];
  function search(dir){
    const list=entries(dir);
    if(!list.some(e=>e.name==='SKILL.md'&&e.isFile())){
      for(const e of list)if(e.isDirectory()) search(join(dir,e.name));
      return;
    }
    const doc=readFileSync(join(dir,'SKILL.md'),'utf8');
    const id=skillMdName(doc);
    const externalPaths=/(?:\/opt\/data\/|\/home\/|\$HOME\/|~\/|\.\.\/)/.test(doc);
    if(!id||!/^[a-z0-9][a-z0-9-]{1,62}$/.test(id)) return;
    const files={};let omitted=0;
    function walk(folder){
      for(const e of entries(folder)){
        const path=join(folder,e.name),rel=relative(dir,path).split(sep).join('/');
        if(e.isDirectory()){if(/^(assets|references|scripts|templates)(\/|$)/.test(rel))walk(path);continue;}
        if(!e.isFile()||!allowed.test(rel)||/secret|credential|token|password|cookie|private.key/i.test(rel)||lstatSync(path).size>8*1024*1024){omitted++;continue;}
        files[rel]=hash(readFileSync(path));
      }
    }
    walk(dir);
    rows.push({id,path:relative(root,dir),status:'review-required',externalPaths,files,omitted,sha256:digest(files)});
  }
  search(root);return rows;
}
// Explicit per-file approval. A changed skill needs a new approval even if the entry file stayed identical.
export function stage(root,review,out,lock){
  const matches=scan(root).filter(r=>r.id===review.id&&r.path===review.path);
  const row=matches[0];
  if(matches.length!==1||review.sha256!==row.sha256||review.reviewed!==true||review.redistributable!==true)throw Error('Missing approval or changed source');
  if(row.externalPaths)throw Error('External paths: port dependencies to a reviewed kit before export');
  if(!Array.isArray(review.include)||!review.include.includes('SKILL.md'))throw Error('Explicit file list required');
  if(!review.packs.every(id=>lock.packs.some(p=>p.id===id)))throw Error('Unknown pack');
  const base=realpathSync(join(root,row.path));
  const files={},data=new Map();let bytes=0;
  for(const rel of review.include){
    if(typeof rel!=='string'||!Object.hasOwn(row.files,rel))throw Error('Unapproved file');
    const path=join(base,rel);
    if(realpathSync(path)!==path||!lstatSync(path).isFile())throw Error('Invalid path');
    const b=readFileSync(path);bytes+=b.length;
    if(bytes>9*1024*1024||hash(b)!==row.files[rel])throw Error('Size limit or changed bytes');
    if(/-----BEGIN [^\n]*PRIVATE KEY-----|(?:api[_-]?key|password|token)\s*[:=]\s*['"]?[\w-]{12,}|gh[pousr]_[\w]{20,}|sk-[\w-]{24,}/i.test(b.toString('latin1')))throw Error('Possible secret: '+rel);
    files[rel]=row.files[rel];data.set(rel,b);
  }
  const manifest={format:1,id:row.id,name:'/'+row.id,version:review.version,status:'candidate',aliases:[],description:review.description,source:review.source,kit:review.kit??null,entry:'SKILL.md',requires:review.requires,packs:review.packs,curation:[],files};
  mkdirSync(out,{recursive:true,mode:0o700});
  const dir=join(out,row.id);mkdirSync(dir,{mode:0o700});
  try{
    for(const [rel,b] of data){const path=join(dir,'files',rel);mkdirSync(dirname(path),{recursive:true});writeFileSync(path,b,{flag:'wx'});}
    writeFileSync(join(dir,'skill.json'),JSON.stringify(manifest,null,2)+'\n',{flag:'wx'});
    const result=validateSkillDir(dir,{status:'candidate',kits:new Set(lock.kits.map(k=>k.id))});
    if(result.issues.length)throw Error(result.issues.join('; '));
    return dir;
  }catch(err){rmSync(dir,{recursive:true,force:true});throw err;}
}
if(process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
 const [root,review,out,expected]=process.argv.slice(2);
 if(root==='--assets'){
   console.log(JSON.stringify(out?syncAssets(review,out,expected):assetManifest(review),null,2));
   process.exitCode=0;
 }else{
 if(!root)throw Error('Pass a skills directory, optionally a reviewed JSON and a fresh staging destination');
 const lock=JSON.parse(readFileSync(new URL('../styles/lock.json',import.meta.url)));
 if(review)console.log(stage(root,JSON.parse(readFileSync(review)),out,lock));
 else console.log(JSON.stringify(scan(root).map(r=>({...r,registeredId:lock.skills.some(s=>s.id===r.id)})),null,2));
 }
}
