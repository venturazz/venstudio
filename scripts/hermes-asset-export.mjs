// Hermes large-asset exporter. Writes review candidates only: no upload, no approval, no worker assignment, no remote fetch.
import {createHash} from 'node:crypto';
import {existsSync,lstatSync,mkdirSync,readFileSync,readdirSync,realpathSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import {dirname,join,relative,resolve,sep} from 'node:path';
import {pathToFileURL} from 'node:url';
import {skillMdName} from '../styles/tools/skills.mjs';

const hash=b=>createHash('sha256').update(b).digest('hex');
const esc=s=>s.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
const byName=(a,b)=>a.name<b.name?-1:a.name>b.name?1:0;
export const ASSET=/\.(glb|png|jpe?g|webp|woff2?|wav|mp3)$/i;
const NAME=/^[a-zA-Z0-9_@+-][a-zA-Z0-9_@+.-]*$/;
const SEMVER=/^\d{1,6}\.\d{1,6}\.\d{1,6}$/;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Generated output and tool folders inside a kit are never part of it.
const SKIP=new Set(['node_modules','__pycache__','venv','out','output','renders','frames','cache','tmp']);
// Roots (relative to the Hermes home) that hold tooling, caches or private deliverables, never a redistributable kit.
const DENY=[/^\/\.?cache(\/|$)/,/^\/home(\/|$)/,/^\/local(\/|$)/,/^\/plugins(\/|$)/,/^\/docs(\/|$)/,/^\/skills(\/|$)/,/\/\.[^/]*venv(\/|$)/,/\/(?:scratch|deliver|out|output|reels)(\/|$)/,/^\/\./];
export const LIMITS={file:128*1024**2,total:512*1024**2,files:4000};
const LICENSE=/^(licen[cs]e|copying|credits|attribution|readme)(\.[a-z]+)?$/i;

export function digest(files){return hash(Object.keys(files).sort().map(p=>`${p}\0${files[p]}\n`).join(''));}
const isDir=p=>existsSync(p)&&lstatSync(p).isDirectory();
const isBlob=(p,id)=>existsSync(p)&&lstatSync(p).isFile()&&hash(readFileSync(p))===id;
function atomic(target,data){
  const temp=target+'.'+process.pid+'.part';
  writeFileSync(temp,data,{flag:'wx',mode:0o600});
  try{renameSync(temp,target);}finally{rmSync(temp,{force:true});}
}

// Directories under HOME that a skill's SKILL.md names, trimmed to the deepest existing directory.
export function referencedRoots(skillDir,home='/opt/data'){
  home=home.replace(/\/+$/,'');
  const doc=readFileSync(join(skillDir,'SKILL.md'),'utf8');
  const depth=home.split('/').length,roots=new Set();
  for(let ref of doc.match(new RegExp(esc(home)+'/[A-Za-z0-9_.\\/-]+','g'))??[]){
    ref=ref.replace(/[.,)`'"]+$/,'').replace(/\/+$/,'');
    while(ref.split('/').length>depth&&!isDir(ref))ref=dirname(ref);
    if(ref.split('/').length>depth)roots.add(ref);
  }
  return [...roots].sort();
}
export function denied(root,home='/opt/data'){
  const rel='/'+relative(home,root).split(sep).join('/');
  return rel.startsWith('/..')||DENY.some(r=>r.test(rel));
}

// Walk a kit root. withHash=false is a cheap size pass used by scan.
export function inventory(root,{withHash=true}={}){
  const files={},sizes={};let bytes=0,count=0;
  (function walk(dir,rel){
    for(const e of readdirSync(dir,{withFileTypes:true}).sort(byName)){
      if(e.name.startsWith('.')||e.isSymbolicLink()||!NAME.test(e.name))continue;
      const abs=join(dir,e.name),r=rel?rel+'/'+e.name:e.name;
      if(e.isDirectory()){if(!SKIP.has(e.name.toLowerCase()))walk(abs,r);continue;}
      if(!e.isFile()||!ASSET.test(e.name))continue;
      const size=lstatSync(abs).size;
      if(size>LIMITS.file)throw Error('File over limit: '+r);
      bytes+=size;count++;
      if(bytes>LIMITS.total||count>LIMITS.files)throw Error('Selection over limit: narrow the root');
      sizes[r]=size;files[r]=withHash?hash(readFileSync(abs)):null;
    }
  })(root,'');
  if(!count)throw Error('No supported asset files');
  const license=readdirSync(root).filter(n=>LICENSE.test(n)).sort();
  return {files,sizes,bytes,count,license,sha256:withHash?digest(files):null};
}

function skillDirs(skillsRoot){
  const out=[];
  (function search(dir){
    const list=readdirSync(dir,{withFileTypes:true}).filter(e=>!e.name.startsWith('.')&&!e.isSymbolicLink()).sort(byName);
    if(list.some(e=>e.name==='SKILL.md'&&e.isFile())){
      const id=skillMdName(readFileSync(join(dir,'SKILL.md'),'utf8'));
      if(id&&/^[a-z0-9][a-z0-9-]{1,62}$/.test(id))out.push({id,dir});
      return;
    }
    for(const e of list)if(e.isDirectory())search(join(dir,e.name));
  })(skillsRoot);
  return out;
}

// Read-only report: which referenced roots could become a kit candidate and why the others cannot.
export function scan(skillsRoot,home='/opt/data'){
  const rows=[];
  for(const {id,dir} of skillDirs(skillsRoot))for(const root of referencedRoots(dir,home)){
    const row={skill:id,root};
    if(denied(root,home)){rows.push({...row,status:'denied'});continue;}
    try{const inv=inventory(root,{withHash:false});rows.push({...row,status:'candidate',files:inv.count,bytes:inv.bytes,license:inv.license});}
    catch(err){rows.push({...row,status:/limit/.test(err.message)?'over-limit':'no-assets',reason:err.message});}
  }
  return rows;
}

// Copy one reviewed-to-be root into staging as content-addressed blobs plus a review-required candidate.
export function exportCandidate({skillsRoot,skill,root,artifact,home='/opt/data',now=()=>new Date().toISOString()}){
  const matches=skillDirs(skillsRoot).filter(s=>s.id===skill);
  if(matches.length!==1)throw Error('Skill not found or ambiguous: '+skill);
  root=resolve(root).replace(/\/+$/,'');
  if(!referencedRoots(matches[0].dir,home).includes(root))throw Error('Root is not referenced by this skill');
  if(denied(root,home))throw Error('Root holds tooling, caches or private output');
  if(realpathSync(root)!==root)throw Error('Root must not traverse a symlink');
  const inv=inventory(root);
  const staging=join(artifact,'large-assets','staging'),blobs=join(staging,'blobs'),dir=join(staging,'candidates',skill);
  const target=join(dir,inv.sha256+'.json');
  if(existsSync(target))return {candidate:target,sha256:inv.sha256,copied:0,reused:true};
  mkdirSync(blobs,{recursive:true,mode:0o700});mkdirSync(dir,{recursive:true,mode:0o700});
  let copied=0;
  for(const [rel,id] of Object.entries(inv.files)){
    const blob=join(blobs,id);
    if(isBlob(blob,id))continue;
    const data=readFileSync(join(root,rel));
    if(hash(data)!==id)throw Error('Asset changed during export: '+rel);
    atomic(blob,data);copied++;
  }
  const candidate={format:1,status:'review-required',skill,skillPath:relative(skillsRoot,matches[0].dir).split(sep).join('/'),source:root,
    createdAt:now(),bytes:inv.bytes,license:inv.license,sha256:inv.sha256,files:inv.files,sizes:inv.sizes};
  atomic(target,JSON.stringify(candidate,null,2)+'\n');
  return {candidate:target,sha256:inv.sha256,files:inv.count,bytes:inv.bytes,copied,reused:false};
}

// Operator approval: a candidate becomes one worker's approved manifest only with an explicit, matching review.
export function promote({candidate:path,review,artifact,worker}){
  if(!UUID.test(worker??''))throw Error('Pass a worker UUID');
  const c=JSON.parse(readFileSync(path,'utf8'));
  if(c.format!==1||c.status!=='review-required'||typeof c.files!=='object'||digest(c.files)!==c.sha256)throw Error('Invalid candidate');
  if(review?.reviewed!==true||review.redistributable!==true||review.sha256!==c.sha256)throw Error('Missing approval or changed candidate');
  if(!SEMVER.test(review.version??'')||!/^[a-z0-9-]{2,63}$/.test(review.kit??''))throw Error('Review needs a kit id and a semver version');
  const pick=review.include??Object.keys(c.files);
  if(!Array.isArray(pick)||!pick.length||pick.some(p=>typeof p!=='string'||!Object.hasOwn(c.files,p)))throw Error('Unapproved file');
  const base=join(artifact,'large-assets'),staged=join(base,'staging','blobs'),blobs=join(base,'blobs'),approved=join(base,'approved');
  mkdirSync(blobs,{recursive:true,mode:0o700});mkdirSync(approved,{recursive:true,mode:0o700});
  // Verify every needed blob before copying any, so a refused review leaves distribution untouched.
  const files={},todo=[];
  for(const rel of [...new Set(pick)].sort()){
    const id=c.files[rel];files[rel]=id;
    const target=join(blobs,id);
    if(isBlob(target,id))continue;
    const data=readFileSync(join(staged,id));
    if(hash(data)!==id)throw Error('Staged blob changed: '+rel);
    todo.push([target,data]);
  }
  for(const [target,data] of todo)atomic(target,data);
  const copied=todo.length;
  atomic(join(approved,worker+'.json'),JSON.stringify({kit:review.kit,version:review.version,files},null,2)+'\n');
  return {worker,kit:review.kit,version:review.version,files:Object.keys(files).length,copied,sha256:digest(files)};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  const [op,a,b,c]=process.argv.slice(2),home=process.env.HERMES_HOME??'/opt/data';
  const usage='Usage: scan SKILLS_ROOT | export SKILLS_ROOT SKILL_ID ROOT (needs ARTIFACT_DIR) | promote CANDIDATE REVIEW_JSON WORKER (needs ARTIFACT_DIR)';
  let out;
  if(op==='scan'&&a)out=scan(a,home);
  else if(op==='export'&&c&&process.env.ARTIFACT_DIR)out=exportCandidate({skillsRoot:a,skill:b,root:c,artifact:process.env.ARTIFACT_DIR,home});
  else if(op==='promote'&&c&&process.env.ARTIFACT_DIR)out=promote({candidate:a,review:JSON.parse(readFileSync(b,'utf8')),artifact:process.env.ARTIFACT_DIR,worker:c});
  else throw Error(usage);
  console.log(JSON.stringify(out,null,2));
}
