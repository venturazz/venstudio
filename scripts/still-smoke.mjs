// Run from repository root with VENSTUDIO_CHROMIUM_PATH pointing to a tested browser.
import {handlers, approveStill, renderDigestOf, VERSION} from "../apps/worker/venstudio-worker.ts";
import {stillRequest, readTaskRequest, normalizeFacadeResult} from "../apps/portal/lib/studio/muse-facade.ts";
import {createHash, randomUUID} from "node:crypto";
import {mkdir, mkdtemp, readdir, readFile, writeFile, cp, rm} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import assert from "node:assert/strict";
const home = await mkdtemp(join(tmpdir(), "plaza-test-"));
const html = join(home, "remotion/html");
const pack = "blocky-story";
const root = join(html, pack);
const hash = data => createHash("sha256").update(data).digest("hex");
process.env.VENSTUDIO_AGENT_TASKS = "1";
process.env.VENSTUDIO_REMOTION_DIR = join(home, "remotion");
await cp(`styles/packs/${pack}/render`, root, {recursive: true});
const hashes = {};
for (const e of await readdir(root, {recursive: true, withFileTypes: true})) {
  const file = join(e.parentPath, e.name);
  if (e.isFile()) hashes[file.slice(root.length + 1)] = hash(await readFile(file));
}
await writeFile(join(html, "packs.json"), JSON.stringify([{id:pack, version:"0.1.2", drawsCaptions:true, sha256:renderDigestOf(hashes)}]));
async function perform(op) {
  const id = randomUUID();
  const workDir = join(home, id);
  await mkdir(workDir);
  const req = readTaskRequest(JSON.parse(JSON.stringify(stillRequest(op))), {type:"general", objective:""});
  const uploads = [];
  await handlers["agent-task"]({home, workDir, signal:AbortSignal.timeout(110000), progress:()=>{},
    job:{id, capability:req.capabilities[0], payload:{mode:"hold", museStage:"facade", facadeTaskId:id, stillOperation:req.still}},
    upload:async (name,file)=>{
      const data = await readFile(file);
      const facts = {name, sha256:hash(data), bytes:data.length};
      uploads.push(facts);
      return facts;
    }});
  const result = normalizeFacadeResult(JSON.parse(await readFile(join(workDir,"result.json"), "utf8")),uploads,"general");
  assert.equal(result.artifacts.length,1);
  assert.equal(result.verification.passed,true);
  assert.deepEqual((await readdir(workDir)).filter(n=>n.endsWith(".mp4")),[]);
  console.log(VERSION, result.answer);
  return {id, file:join(workDir,"still.jpg"), sha:result.artifacts[0].sha256};
}
try {
  const frame = await perform({kind:"capture",pack,scene:"plaza"});
  const sha256 = await approveStill(home,frame.id,frame.file);
  await rm(root,{recursive:true}); // importing cannot depend on a second render
  const linked = await perform({kind:"attach",parent:frame.id,sha256});
  assert.equal(frame.sha,linked.sha);
  if (process.argv[2]) await cp(linked.file,process.argv[2]);
} finally {await rm(home,{recursive:true,force:true});}
