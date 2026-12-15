import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,rm,writeFile,readFile,mkdir} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createServer} from "node:http";
import {createHash} from "node:crypto";
import {newSigningKey} from "../portal/lib/update-manifest.ts";
import {assetResponse} from "../portal/lib/large-assets.ts";
import {PortalClient,syncLargeAssets} from "./venstudio-worker.ts";
const sha=(data:string)=>createHash("sha256").update(data).digest("hex");
test("signed distribution: isolation, rollback, repair, reuse and failed download",async()=>{
 const root=await mkdtemp(join(tmpdir(),"asset-test-")), home=join(root,"home");
 const key=newSigningKey(),id="11111111-1111-4111-8111-111111111111";
 const file=join(root,"approved",id+".json");
 const publish=async(version:string,data:string)=>{
  await writeFile(join(root,"blobs",sha(data)),data);
  await writeFile(file,JSON.stringify({kit:"actors",version,files:{"a.glb":sha("A"),"b.glb":sha(data)}}));
 };
 let transfers=0,bad=false;
 const server=createServer(async(req,res)=>{
  try{
   assert.equal(req.headers.authorization,"Bearer test");
   const url=new URL(req.url!,"http://localhost");
   const response=await assetResponse(root,id,url,async()=>key);
   if(url.searchParams.has("blob")){transfers++;if(bad){res.end("broken");return;}}
   res.writeHead(response.status,Object.fromEntries(response.headers));res.end(Buffer.from(await response.arrayBuffer()));
  }catch{res.writeHead(500);res.end()}
 });
 try{
  await mkdir(join(root,"approved"));await mkdir(join(root,"blobs"));await writeFile(join(root,"blobs",sha("A")),"A");
  await new Promise<void>(done=>server.listen(0,"127.0.0.1",done));
  const addr=server.address();if(!addr||typeof addr==="string")throw Error();
  const client=new PortalClient(`http://127.0.0.1:${addr.port}`,"test");
  const run=()=>syncLargeAssets(client,home,key.publicKey);
  assert.equal(await run(),null);
  await publish("1.0.0","B");
  await assert.rejects(syncLargeAssets(client,home,newSigningKey().publicKey),/signature/);
  const first=await run();if(!first)throw Error();assert.equal(first.downloads,2);
  assert.equal((await run())?.downloads,0);
  await writeFile(join(first.dir,"a.glb"),"tampered");
  const repaired=await run();assert.equal(await readFile(join(repaired!.dir,"a.glb"),"utf8"),"A");
  const before=transfers;
  await publish("2.0.0","C");bad=true;
  await assert.rejects(run());
  assert.equal(await readFile(join(home,"large-assets/current.json"),"utf8"),JSON.stringify(repaired!.release));
  bad=false;assert.equal((await run())?.downloads,1);assert.equal(transfers,before+2);
  await publish("1.0.0","B");assert.equal((await run())?.downloads,0);
  const q=new URL("http://localhost/?blob="+sha("C"));
  assert.equal((await assetResponse(root,id,q,async()=>key)).status,404);
  assert.notEqual((await assetResponse(root,id.replace(/^1/,"2"),q,async()=>key)).status,200);
  await writeFile(file,JSON.stringify({kit:"actors",version:"1.0.0",files:{"../bad.glb":sha("A")}}));
  await assert.rejects(run());
 }finally{server.close();await rm(root,{force:true,recursive:true});}
});
