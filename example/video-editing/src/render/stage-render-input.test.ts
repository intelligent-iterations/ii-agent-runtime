import {test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdtempSync,mkdirSync,statSync,writeFileSync,rmSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {stageInput} from './stage-render-input.js';
import {parseVideoRenderSettings} from '../video-render-settings.js';

function fixture(){
 const root=mkdtempSync(join(tmpdir(),'video-input-'));const project=join(root,'project');mkdirSync(project);
 const renderSettings=parseVideoRenderSettings({editor:'moviepy',image:'example.test/worker@sha256:'+'a'.repeat(64),project,inputs:['assets'],command:['render'],output:join(root,'result'),cpu:1,memoryMiB:256,diskGiB:1,timeoutSeconds:240,maxInputMiB:1,maxOutputMiB:1,expectedVideos:1},root);
 const stage=join(root,'stage');mkdirSync(stage);
 return {root,project,stage,c: renderSettings,close:()=>rmSync(root,{recursive:true,force:true})};
}

test('staging bounds empty directory traversal',async()=>{
 const workspaceFixture=fixture();try{
  const assets=join(workspaceFixture.project,'assets');mkdirSync(assets);writeFileSync(join(assets,'one.txt'),'one');
  for(let index=0;index<4097;index++)mkdirSync(join(assets,'dir'+index));
  await assert.rejects(stageInput(workspaceFixture.c,workspaceFixture.stage),/4096 visited entries/);
 }finally{workspaceFixture.close();}
});
test('excluded entries consume the traversal budget',async()=>{
 const workspaceFixture=fixture();try{
  const assets=join(workspaceFixture.project,'assets');mkdirSync(assets);
  for(let index=0;index<4097;index++)writeFileSync(join(assets,'.hidden'+index),'');
  await assert.rejects(stageInput(workspaceFixture.c,workspaceFixture.stage),/4096 visited entries/);
 }finally{workspaceFixture.close();}
});
test('staging rejects excessive nesting',async()=>{
 const workspaceFixture=fixture();try{
  let directory=join(workspaceFixture.project,'assets');mkdirSync(directory);
  for(let index=0;index<34;index++){directory=join(directory,'nested');mkdirSync(directory);}
  await assert.rejects(stageInput(workspaceFixture.c,workspaceFixture.stage),/32 directory levels/);
 }finally{workspaceFixture.close();}
});
test('staging observes deadlines and cancellation before provisioning',async()=>{
 const workspaceFixture=fixture();try{
  mkdirSync(join(workspaceFixture.project,'assets'));writeFileSync(join(workspaceFixture.project,'assets','video'),'data');
  await assert.rejects(stageInput(workspaceFixture.c,workspaceFixture.stage,{deadlineMs:Date.now()-1,signal:new AbortController().signal}),/staging deadline/);
  const abort=new AbortController();const pending=stageInput(workspaceFixture.c,workspaceFixture.stage,{deadlineMs:Date.now()+10000,signal:abort.signal});
  setImmediate(()=>abort.abort());await assert.rejects(pending,/abort/i);
 }finally{workspaceFixture.close();}
});
test('growing inputs cannot bypass the byte cap',async()=>{
 const workspaceFixture=fixture();let timer:NodeJS.Timeout|undefined;try{
  mkdirSync(join(workspaceFixture.project,'assets'));const source=join(workspaceFixture.project,'assets','large.bin');writeFileSync(source,Buffer.alloc(1048576));
  timer=setInterval(()=>writeFileSync(source,Buffer.alloc(65536),{flag:'a'}),1);
  await assert.rejects(stageInput(workspaceFixture.c,workspaceFixture.stage),/changed|maxInputMiB/);
  const staged=join(workspaceFixture.stage,'assets','large.bin');if(existsSync(staged))assert.ok(statSync(staged).size<=1048576);
 }finally{clearInterval(timer);workspaceFixture.close();}
});

test('inputs exclude hidden and common key files and reject symlinks',async()=>{
  const workspaceFixture=fixture();try{
    const projectDirectory=workspaceFixture.project;mkdirSync(join(projectDirectory,'assets'));mkdirSync(join(projectDirectory,'assets','.private'));
    writeFileSync(join(projectDirectory,'assets','render.py'),'safe');writeFileSync(join(projectDirectory,'assets','secret.key'),'private');writeFileSync(join(projectDirectory,'assets','.private','token'),'private');
    const result=await stageInput({...workspaceFixture.c,inputs:['assets']},workspaceFixture.stage);
    assert.deepEqual(Object.keys(result),['assets/render.py']);
    symlinkSync('render.py',join(projectDirectory,'assets','linked.py'));
    await assert.rejects(stageInput({...workspaceFixture.c,inputs:['assets/linked.py']},workspaceFixture.stage),/symbolic links/);
  }finally{workspaceFixture.close();}
});
