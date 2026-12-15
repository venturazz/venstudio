// This file also runs in the browser. Never read the filesystem here.
type Pin = { id:string; version:string; sha256:string };
type Skill = Pin & { status:string; kit:Pin|null };
export type AssetLock = { format:1; pack:Pin; skills:Skill[] };
type Index = { packs: Pin[]; kits?: Pin[]; skills?: (Pin & {status:string;kit:string|null;packs?:string[]})[] };
function pin(raw:unknown):Pin {
  const p=raw as Partial<Pin>|null;
  if (!p || typeof p.id!=="string" || !/^[a-z0-9][a-z0-9-]{1,62}$/.test(p.id) ||
      typeof p.version!=="string" || !/^\d+\.\d+\.\d+$/.test(p.version) ||
      typeof p.sha256!=="string" || !/^[0-9a-f]{64}$/.test(p.sha256)) throw Error("Invalid registry pin");
  return {id:p.id,version:p.version,sha256:p.sha256};
}
function one(rows:Pin[],id:string){
  const matches=rows.filter(r=>r.id===id);
  if(matches.length!==1) throw Error(`Missing or ambiguous dependency: ${id}`);
  return pin(matches[0]);
}
export function readAssets(raw:unknown):AssetLock {
  const a=raw as Partial<AssetLock>|null;
  if(a?.format!==1 || !Array.isArray(a.skills)) throw Error("Invalid registry lock");
  const skills=a.skills.map(s=>{
    if(s.status!=="curated" && s.status!=="candidate") throw Error("Invalid skill status");
    return {...pin(s),status:s.status,kit:s.kit===null?null:pin(s.kit)};
  }).sort((a,b)=>a.id.localeCompare(b.id));
  if(new Set(skills.map(s=>s.id)).size!==skills.length) throw Error("Duplicate skill");
  return {format:1,pack:pin(a.pack),skills};
}
export function resolveAssets(index:Index,id:string,version:string):AssetLock {
  const pack=one(index.packs,id);
  if(pack.version!==version) throw Error(`Pack ${id}@${version} is no longer installed`);
  const skills=(index.skills??[]).filter(s=>s.packs?.includes(id)).map(s=>({
    ...pin(s),status:s.status,kit:s.kit===null?null:one(index.kits??[],s.kit)
  }));
  return readAssets({format:1,pack,skills});
}
export function assertAssets(saved:AssetLock,current:AssetLock){
  if(JSON.stringify(readAssets(saved))!==JSON.stringify(readAssets(current)))
    throw Error(`Assets changed for ${saved.pack.id}. Restore the approved version or start a new run.`);
}
