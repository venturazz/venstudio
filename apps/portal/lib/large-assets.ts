import {createPrivateKey,sign} from "node:crypto";
import {lstat,readFile} from "node:fs/promises";
import {join} from "node:path";
import {createReadStream} from "node:fs";
import {Readable} from "node:stream";

const headers={"cache-control":"private, no-store","x-content-type-options":"nosniff"};
const empty=(status:number)=>new Response(null,{status,headers});
// Only an operator-selected manifest under the authenticated worker UUID can grant access.
export async function assetResponse(root:string,worker:string,url:URL,key:()=>Promise<{privateKey:string}>) {
  if(!/^[a-f0-9-]{36}$/i.test(worker))return empty(403);
  const file=join(root,"approved",worker+".json");
  const info=await lstat(file).catch((err:NodeJS.ErrnoException)=>{if(err.code!=="ENOENT")throw err;return null;});
  const blob=url.searchParams.get("blob");
  if(!info)return empty(blob===null?204:404);
  if(!info.isFile()||info.size>512*1024)return empty(422);
  const {kit,version,files}=JSON.parse(await readFile(file,"utf8"));
  if(typeof kit!=="string"||!/^[a-z0-9-]{2,63}$/.test(kit)||typeof version!=="string"||!/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(version)||
     !files||typeof files!=="object"||Array.isArray(files))return empty(422);
  const entries=Object.entries(files);
  if(!entries.length||entries.length>2000)return empty(422);
  const sizes:Record<string,number>={};let bytes=0;
  for(const [name,id] of entries){
    if(typeof id!=="string"||!/^[a-f0-9]{64}$/.test(id)||name.length>220||
       !/^(?:[a-zA-Z0-9_@+-][a-zA-Z0-9_@+.-]*\/)*[a-zA-Z0-9_@+-][a-zA-Z0-9_@+.-]*\.(glb|png|jpe?g|webp|woff2?|wav|mp3)$/i.test(name))return empty(422);
    if(blob!==null&&id!==blob)continue;
    const stat=await lstat(join(root,"blobs",id));
    if(!stat.isFile()||!stat.size||stat.size>128*1024**2)return empty(422);
    sizes[id]=stat.size;bytes+=stat.size;
    if(bytes>1024**3)return empty(413);
  }
  if(blob!==null){
    if(!Object.hasOwn(sizes,blob))return empty(404);
    const body=Readable.toWeb(createReadStream(join(root,"blobs",blob))) as ReadableStream<Uint8Array>;
    return new Response(body,{headers:{...headers,"content-type":"application/octet-stream","content-length":String(sizes[blob])}});
  }
  const nonce=url.searchParams.get("nonce");
  if(!nonce||!/^\w{32}$/.test(nonce))return empty(400);
  const message=JSON.stringify({kind:"venstudio-asset-set-v1",nonce,kit,version,files,sizes});
  const privateKey=createPrivateKey({key:Buffer.from((await key()).privateKey,"base64"),format:"der",type:"pkcs8"});
  const signature=sign(null,Buffer.from(message),privateKey).toString("base64");
  return Response.json({message,signature},{headers});
}
