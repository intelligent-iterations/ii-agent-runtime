import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync,rmSync,readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import type {ExecutionTarget,Worker,WorkerResources} from '@intelligent-iterations/ii-agent-runtime/pipeline';
import {runTelemetry} from '@intelligent-iterations/ii-agent-runtime/runtime';
import {listRunHistory,readRunHistory} from '@intelligent-iterations/ii-agent-runtime/telemetry';
import {parseVideoRenderSettings} from '../src/video-render-settings.js';
import {recordedRender,renderProject} from '../src/render/render-project.js';
import type {TargetFactory} from '../src/render/render-execution.js';
import {tarBuffer} from './tar-fixture.js';

function fixture(){
  const root=mkdtempSync(join(tmpdir(),'video-test-'));
  mkdirSync(join(root,'project'));writeFileSync(join(root,'project','source.mp4'),'input');
  const value={editor:'moviepy',image:'example.test/moviepy@sha256:'+'a'.repeat(64),project:'project',inputs:['source.mp4'],command:['render','--all'],output:'result',cpu:1,memoryMiB:1024,diskGiB:2,timeoutSeconds:600,maxInputMiB:1,maxOutputMiB:1,expectedVideos:1};
  return {root,value,c:parseVideoRenderSettings(value,root),close:()=>rmSync(root,{recursive:true,force:true})};
}
function target(options:{renderFailure?:boolean;cleanupFailure?:boolean;stream?:Buffer;abort?:AbortController;proof?:unknown;collected?:unknown}={}){
  let closed=0,sessionClosed=0,requested:WorkerResources|undefined;
  const video=Buffer.from('video fixture');
  const data=tarBuffer([{name:'short.mp4',data:video}]);
  const proof={videos:[{file:'short.mp4',bytes:video.length,sha256:createHash('sha256').update(video).digest('hex'),width:16,height:32,duration_s:1,audio:true,full_decode:'passed'}]};
  let provisioned=0;
  const worker:Worker={workspace:'/workspace/repository',
    async load(path){
      if(provisioned===1)assert.equal(readFileSync(join(path,'source.mp4'),'utf8'),'input');
      else {assert.equal(readFileSync(join(path,'out','short.mp4'),'utf8'),'video fixture');assert.deepEqual(readdirSync(path),['out']);}
    },
    async run(request){
      if (request.command === 'cat' && request.args[0] === '/workspace/render.log') return 'renderer output';
      if (request.command === 'python3') {
        return simulatePythonCommand(request, { abort: options.abort, renderFailure: options.renderFailure,
          proof: options.proof ?? proof, collected: options.collected ?? { ok: true } });
      }
      return '';
    },
    async open(){return {output:(async function*(){yield options.stream??data;})(),completion:Promise.resolve({exitCode:0}),write:async()=>{},end(){},async close(){sessionClosed++;}};},
    async setup(){throw Error('offline execution must not set up network access');},
    async isolate(){throw Error('offline execution must retain provisioned network=none');},
  };
  const execution:ExecutionTarget={async provision(resources,context){assert.ok(context?.signal);assert.equal(closed,provisioned);requested=resources;provisioned++;return worker;},async close(){closed++;if(options.cleanupFailure)throw Error('cleanup');}};
  const factory:TargetFactory=()=>execution;
  return {factory,data,get closed(){return closed;},get sessionClosed(){return sessionClosed;},get requested(){return requested;}};
}

function simulatePythonCommand(request: Parameters<Worker['run']>[0], options: {
  abort: AbortController | undefined; renderFailure: boolean | undefined; proof: unknown; collected: unknown;
}): string {
  if (request.args[3] === 'render') {
    options.abort?.abort();
    request.signal?.throwIfAborted();
    return JSON.stringify({ exit_code: options.renderFailure ? 1 : 0 });
  }
  if (request.args[2].includes('full_decode')) return JSON.stringify(options.proof);
  if (request.args[2].includes('candidates.tar')) return JSON.stringify(options.collected);
  return '';
}

test('input byte limit fails before provisioning',async()=>{
  const workspaceFixture=fixture();const executionTarget=target();try{
    writeFileSync(join(workspaceFixture.root,'project','source.mp4'),Buffer.alloc(1048577));
    await assert.rejects(renderProject(workspaceFixture.c,executionTarget.factory),/maxInputMiB/);assert.equal(executionTarget.requested,undefined);
  }finally{workspaceFixture.close();}
});
for(const editor of ['hyperframes','remotion','moviepy'] as const)test(editor+': production runner exports hashes and closes the target',async()=>{
  const workspaceFixture=fixture(),executionTarget=target();try{
    const result=await renderProject({...workspaceFixture.c,editor},executionTarget.factory);
    assert.equal(result.status,'passed');assert.equal(result.cleanup,'confirmed');assert.equal(executionTarget.closed,2);assert.equal(executionTarget.sessionClosed,1);
    assert.equal(executionTarget.requested?.diskGiB,2);assert.equal(executionTarget.requested?.image,workspaceFixture.c.image);
    assert.equal(result.artifact?.sha256,createHash('sha256').update(readFileSync(join(workspaceFixture.c.output,'videos.tar'))).digest('hex'));
    assert.ok(readFileSync(join(workspaceFixture.c.output,'videos.tar')).includes(Buffer.from('video fixture')));
    assert.equal(JSON.parse(readFileSync(join(workspaceFixture.c.output,'run.json'),'utf8')).status,'passed');
  }finally{workspaceFixture.close();}
});
test('editor failure retains record and still cleans up',async()=>{
  const workspaceFixture=fixture(),executionTarget=target({renderFailure:true});try{
    const result=await renderProject(workspaceFixture.c,executionTarget.factory);assert.equal(result.status,'failed');assert.equal(result.cleanup,'confirmed');assert.equal(executionTarget.closed,1);assert.ok(!existsSync(join(workspaceFixture.c.output,'videos.tar')));
  }finally{workspaceFixture.close();}
});
test('oversized export deletes the partial file and closes transport',async()=>{
  const workspaceFixture=fixture(),executionTarget=target({stream:Buffer.alloc(2*1048576+1)});try{
    const result=await renderProject(workspaceFixture.c,executionTarget.factory);assert.equal(result.status,'failed');assert.equal(executionTarget.closed,1);assert.equal(executionTarget.sessionClosed,1);
    assert.ok(!existsSync(join(workspaceFixture.c.output,'videos.tar.part')));assert.ok(!existsSync(join(workspaceFixture.c.output,'videos.tar')));
  }finally{workspaceFixture.close();}
});
test('cleanup failure fails the run',async()=>{
  const workspaceFixture=fixture(),executionTarget=target({cleanupFailure:true});try{
    const result=await renderProject(workspaceFixture.c,executionTarget.factory);assert.equal(result.status,'failed');assert.equal(result.cleanup,'failed');assert.match(result.error!,/retain run.json/);
  }finally{workspaceFixture.close();}
});
test('cancellation reaches commands and cleanup',async()=>{
  const workspaceFixture=fixture(),abort=new AbortController(),executionTarget=target({abort});try{
    const result=await renderProject(workspaceFixture.c,executionTarget.factory,abort.signal);assert.equal(result.status,'failed');assert.equal(result.error,'Render cancelled');assert.equal(executionTarget.closed,1);
  }finally{workspaceFixture.close();}
});
test('existing outputs are preserved',async()=>{
  const workspaceFixture=fixture(),executionTarget=target();try{
    mkdirSync(workspaceFixture.c.output);writeFileSync(join(workspaceFixture.c.output,'keep'),'previous');
    await assert.rejects(renderProject(workspaceFixture.c,executionTarget.factory),/output: choose a new directory/);assert.equal(executionTarget.requested,undefined);assert.equal(readFileSync(join(workspaceFixture.c.output,'keep'),'utf8'),'previous');
  }finally{workspaceFixture.close();}
});

test('hostile renderer archive fails before a validator is provisioned',async()=>{
 const workspaceFixture=fixture(),executionTarget=target({stream:tarBuffer([{name:'../outside.mp4',data:Buffer.from('x')}])});try{
  const result=await renderProject(workspaceFixture.c,executionTarget.factory);assert.equal(result.status,'failed');assert.equal(result.cleanup,'confirmed');
  assert.match(result.error!,/Unsafe or invalid candidate archive/);assert.equal(executionTarget.closed,1);assert.ok(!existsSync(join(workspaceFixture.c.output,'videos.tar')));
 }finally{workspaceFixture.close();}
});
test('validator proof must match coordinator-owned video hashes',async()=>{
 const workspaceFixture=fixture(),executionTarget=target({proof:{videos:[{file:'short.mp4',bytes:13,sha256:'0'.repeat(64),width:16,height:32,duration_s:1,audio:true,full_decode:'passed'}]}});try{
  const result=await renderProject(workspaceFixture.c,executionTarget.factory);assert.equal(result.status,'failed');assert.match(result.error!,/Invalid export proof/);
  assert.equal(executionTarget.closed,2);assert.ok(!existsSync(join(workspaceFixture.c.output,'videos.tar')));assert.ok(!existsSync(join(workspaceFixture.c.output,'videos.tar.part')));
 }finally{workspaceFixture.close();}
});

test('project filenames cannot collide with coordinator temporary files',async()=>{
 const workspaceFixture=fixture(),executionTarget=target();try{
  writeFileSync(join(workspaceFixture.c.project,'candidate.tar'),'input');mkdirSync(join(workspaceFixture.c.project,'validation'));
  writeFileSync(join(workspaceFixture.c.project,'validation','notes.txt'),'input');
  const result=await renderProject({...workspaceFixture.c,inputs:['source.mp4','candidate.tar','validation']},executionTarget.factory);
  assert.equal(result.status,'passed');assert.equal(result.cleanup,'confirmed');
 }finally{workspaceFixture.close();}
});

test('collection problems name the fix without echoing renderer output',async()=>{
 for(const [collected,expected] of [
  [{error:'too-few',found:1},/wrote 1 MP4 to out\/, but expectedVideos is 1/],
  [{error:'no-out'},/out\/ folder at the project root/],
  [{error:'too-few',found:'<script>'},/^Video collection failed$/],
  [{error:'anything else',message:'renderer-controlled text'},/^Video collection failed$/],
 ] as [unknown,RegExp][]){
  const workspaceFixture=fixture(),executionTarget=target({collected});try{
   const result=await renderProject(workspaceFixture.c,executionTarget.factory);assert.equal(result.status,'failed');assert.match(result.error!,expected);
   assert.equal(result.cleanup,'confirmed');assert.equal(executionTarget.closed,1);
  }finally{workspaceFixture.close();}
 }
});
test('validation problems say which video failed which check',async()=>{
 for(const [proof,expected] of [
  [{error:'landscape',file:'short.mp4',width:1280,height:720},/^short\.mp4 is 1280×720; videos must be portrait/],
  [{error:'no-audio',file:'short.mp4'},/^short\.mp4 has no audio stream/],
  [{error:'duration',file:'../x.mp4',seconds:200},/^A video lasts 200 seconds/],
 ] as [unknown,RegExp][]){
  const workspaceFixture=fixture(),executionTarget=target({proof});try{
   const result=await renderProject(workspaceFixture.c,executionTarget.factory);assert.equal(result.status,'failed');assert.match(result.error!,expected);
   assert.equal(executionTarget.closed,2);assert.ok(!existsSync(join(workspaceFixture.c.output,'videos.tar')));
  }finally{workspaceFixture.close();}
 }
});

// The journal the console reads, written to a temporary history: never to your own.
test('each render records its workers, spans, output sizes and cleanup in the run journal',async()=>{
 const worker=(role:string)=>[`supervisor:worker.provisioned:${role}`,`supervisor:worker.isolated:${role}`];
 const rendered=['renderer:render.started:',...worker('renderer'),'renderer:render.completed:'];
 for(const [name,options,status,expected] of [
  ['passed',{},'succeeded',[...rendered,'supervisor:cleanup.completed:renderer','validator:validation.started:',...worker('validator'),
   'validator:validation.completed:','supervisor:cleanup.completed:validator']],
  ['invalid video',{proof:{error:'landscape',file:'short.mp4',width:1280,height:720}},'failed',[...rendered,'supervisor:cleanup.completed:renderer',
   'validator:validation.started:',...worker('validator'),'validator:validation.failed:','supervisor:cleanup.completed:validator']],
  ['cleanup failure',{cleanupFailure:true},'failed',[...rendered,'supervisor:cleanup.failed:renderer','supervisor:cleanup.failed:renderer']],
 ] as [string,Parameters<typeof target>[0],string,string[]][]){
  const workspaceFixture=fixture(),executionTarget=target(options),history=join(workspaceFixture.root,'history');try{
   const result=await recordedRender(workspaceFixture.c,runTelemetry({history}),{targetFactory:executionTarget.factory});
   const [run]=listRunHistory(history).runs;
   assert.equal(run.status,status,name);assert.equal(run.harness,undefined);
   assert.deepEqual(run.worker,{image:workspaceFixture.c.image,cpu:1,memoryMiB:1024,timeoutSeconds:600});
   const {project:_project,output:_output,...configuration}=workspaceFixture.c;
   assert.equal(run.configurationDigest,'sha256:'+createHash('sha256').update(JSON.stringify(configuration)).digest('hex'),'settings without local folders');
   const {events}=readRunHistory(run.runId,history)!;
   assert.deepEqual(events.map(event=>`${event.source}:${event.type}:${event.data.worker??''}`),expected,name);
   assert.ok(!JSON.stringify(events).includes(workspaceFixture.root),'no local paths');
   const data=(type:string)=>events.find(event=>event.type===type)?.data;
   assert.deepEqual(data('render.started'),{id:result.runId,name:'moviepy',inputs:1,inputBytes:5});
   if(name==='passed'){
    assert.deepEqual(data('validation.completed'),{id:result.runId,videos:1,videoBytes:13,archiveBytes:result.media!.archive_bytes});
    assert.deepEqual(data('cleanup.completed'),{worker:'renderer',cleanup:'confirmed'});
   }
   if(name==='invalid video')assert.deepEqual(data('validation.failed'),{id:result.runId,phase:'validation'});
  }finally{workspaceFixture.close();}
 }
});
