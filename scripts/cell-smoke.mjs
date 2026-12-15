import {stageLockedScene,checkLockedPreview,captureHtml} from '../apps/worker/venstudio-worker.ts';
import {CELL} from '../apps/portal/lib/studio/visual-contract.ts';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';import {join,resolve} from 'node:path';
const chrome=process.env.VENSTUDIO_CHROMIUM_PATH;
if(!chrome || !process.argv[2])throw Error('Set VENSTUDIO_CHROMIUM_PATH and give an output directory');
const cwd=await mkdtemp(join(tmpdir(),'cell-check-')),signal=AbortSignal.timeout(240000);
try{
const root=await stageLockedScene(cwd,{dir:resolve('styles/packs/blocky-story/render'),id:CELL.pack,version:CELL.version,sha256:CELL.sha256,drawsCaptions:true},CELL);
const size={width:432,height:768,totalFrames:180,fps:12};
const props={...size,captions:[]};
const frames=await checkLockedPreview(chrome,root,props,cwd,signal);
for(const [i,data] of frames.entries())await writeFile(join(process.argv[2],'cell-'+i+'.jpg'),data);
console.log('preflight',frames.map(x=>x.length));
if(process.argv.includes('--video')){
 const res=await captureHtml({root,cwd,chrome,signal,props,...size,inDir:null,burn:null,timeoutMs:230000,output:join(process.argv[2],'cell.mp4')});
 console.log(res.frames,res.violations,res.consoleErrors);
 if(res.frames!==size.totalFrames || res.violations.length || res.consoleErrors.length)throw Error('bad capture');
}
}finally{await rm(cwd,{recursive:true,force:true});}
