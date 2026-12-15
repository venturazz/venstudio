// Manual staging tool for an operator. No automatic worker assignment, no proxying, no remote URL fetch.
import {createHash} from "node:crypto";
import {readFileSync,readdirSync,lstatSync,mkdirSync,writeFileSync,renameSync,rmSync,existsSync} from "node:fs";
import {dirname,join} from "node:path";
const hash=(b)=>createHash("sha256").update(b).digest("hex");
const allowed=/^(?:[a-zA-Z0-9_@+-][a-zA-Z0-9_@+.-]*\/)*[a-zA-Z0-9_@+-][a-zA-Z0-9_@+.-]*\.(glb|png|jpe?g|webp|woff2?|wav|mp3)$/i;
const SEMVER=/^\d{1,6}\.\d{1,6}\.\d{1,6}$/;
function scan(root,workerId,version,kit){
  if(!/^[a-f0-9-]{36}$/i.test(workerId))throw Error("Pass a worker UUID");
  if(!SEMVER.test(version))throw Error("Pass a semver version");
  if(!/^[a-z0-9-]{2,63}$/.test(kit))throw Error("Pass a kit id");
  const files={};
  function walk(dir,rel=""){
    for(const name of readdirSync(dir,{withFileTypes:true}).filter(e=>!e.name.startsWith(".")&&!e.isSymbolicLink())){
      const abs=join(dir,name.name),r=rel?rel+"/"+name.name:name.name;
      if(name.isDirectory()){if(!/^(?:glb|models|textures|audio|fonts|images)$/.test(name.name))continue;walk(abs,r);continue;}
      if(!name.isFile()||!allowed.test(r)||lstatSync(abs).size>128*1024**2)continue;
      files[r]=hash(readFileSync(abs));
    }
  }
  walk(root);
  if(!Object.keys(files).length)throw Error("No supported asset files found");
  return {kit,version,files};
}
const [op,arg1,arg2,arg3]=process.argv.slice(2);
const root=process.env.ARTIFACT_DIR;
if(!root||!op)throw Error("Set ARTIFACT_DIR. Usage: --stage SRC WORKER VERSION KIT | --approve WORKER | --list | --revoke WORKER");
const approved=join(root,"large-assets","approved"),blobs=join(root,"large-assets","blobs");
mkdirSync(approved,{recursive:true});mkdirSync(blobs,{recursive:true});
if(op==="--list"){
  for(const id of readdirSync(approved).filter(f=>f.endsWith(".json"))){
    const m=JSON.parse(readFileSync(join(approved,id),"utf8"));
    console.log(id.slice(0,-5),`${m.kit}@${m.version}`,Object.keys(m.files).length,Object.keys(m.files).map(n=>m.files[n]).reduce((s,h)=>s+1,0)+ " entries");
  }
  process.exit(0);
}
if(op==="--revoke"){
  rmSync(join(approved,arg1+".json"),{force:true});
  console.log("revoked",arg1);
  process.exit(0);
}
if(op==="--stage"){
  const manifest=scan(arg1,arg2,arg3,process.argv[6]);
  const manifestPath=join(approved,arg2+".json");
  const staged=manifestPath+"."+process.pid+".part";
  writeFileSync(staged,JSON.stringify(manifest,null,2)+"\n",{flag:"wx",mode:0o600});
  try{
    let copied=0;
    for(const [rel,id] of Object.entries(manifest.files)){
      const src=join(arg1,rel),target=join(blobs,id),temp=target+"."+process.pid+".part";
      if(existsSync(target)&&lstatSync(target).isFile()&&hash(readFileSync(target))===id)continue;
      writeFileSync(temp,readFileSync(src),{flag:"wx",mode:0o600});
      if(hash(readFileSync(temp))!==id)throw Error("Verification failed: "+rel);
      renameSync(temp,target);copied++;
    }
    renameSync(staged,manifestPath);
    console.log(JSON.stringify({worker:arg2,...manifest,copied}));
  }catch(err){
    rmSync(staged,{force:true});throw err;
  }
}
