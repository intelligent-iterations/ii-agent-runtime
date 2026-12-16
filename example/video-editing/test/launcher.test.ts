// npm run demo's own code with Docker intercepted: image builds, the coordinator
// container and its arguments, result extraction and setup errors. No Docker needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {cpSync,existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {createHash} from 'node:crypto';
import {parseVideoRenderSettings,VideoRenderSettingsError,type Editor} from '../src/video-render-settings.js';
import {stageInput} from '../src/render/stage-render-input.js';
import {exampleDirectory,runDemo,type VideoDemoOptions} from '../src/video-editing-demo.js';
import {VideoDemoError} from '../src/launcher/video-demo-error.js';
import type {RunHostCommand} from '../src/launcher/video-editing-host.js';
import {tarBuffer} from './tar-fixture.js';

const source=exampleDirectory();
const digest='sha256:'+'b'.repeat(64);
const now=new Date('2026-11-16T04:30:00Z');
// Result folders are named in local time.
const two=(number:number)=>String(number).padStart(2,'0');
const stamp=`${now.getFullYear()}${two(now.getMonth()+1)}${two(now.getDate())}-${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}`;

function workspace(){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'video-launcher-')));
  const example=join(root,'video-editing');
  for(const name of ['config.example.json','sample','images','coordinator','package.json','package-lock.json','tsconfig.json','src','scripts'])
    cpSync(join(source,name),join(example,name),{recursive:true});
  return {root,example,close:()=>rmSync(root,{recursive:true,force:true})};
}
type Call={command:string;args:string[]};
function docker(options:{images?:string[];digests?:string[]|null;daemon?:boolean;status?:'passed'|'failed';exitCode?:number;cleanup?:string;corruptArchive?:boolean}={}){
  const calls:Call[]=[],attached:string[][]=[],logs:string[]=[];
  const present=new Set(options.images??[]);
  const runCommand:RunHostCommand=(command,args)=>{
    calls.push({command,args});
    if(command==='tar')return execFileSync('tar',args,{encoding:'utf8'});
    if (command === 'npm') return packFixture(args);
    const result = simulateDockerCommand(args, present, options);
    if (result !== undefined) return result;
    throw Error('unexpected docker '+args.join(' '));
  };
  // Plays the coordinator: reads the mounted config and writes a run record and archive.
  const attach=(args:string[])=>{
    attached.push(args);
    const path=args[args.indexOf('--config')+1],renderSettings=JSON.parse(readFileSync(path,'utf8'));
    const output=join(dirname(path),renderSettings.output);mkdirSync(output);
    const videos=['short-1.mp4','short-2.mp4'].map(file=>({file,data:Buffer.from('video '+file)}));
    const archive=tarBuffer(videos.map(video=>({name:video.file,data:video.data})));
    writeFileSync(join(output,'videos.tar'),options.corruptArchive?Buffer.alloc(archive.length):archive);
    writeFileSync(join(output,'run.json'),JSON.stringify({runId:'run-1',status:options.status??'passed',cleanup:options.cleanup??'confirmed',error:options.status==='failed'?'Editor command failed; see command.log.':undefined,
      artifact:{file:'videos.tar',bytes:archive.length,sha256:createHash('sha256').update(archive).digest('hex')},
      media:{videos:videos.map(video=>({file:video.file,sha256:createHash('sha256').update(video.data).digest('hex')}))}}));
    return options.exitCode??(options.status==='failed'?1:0);
  };
  return {calls,attached,logs,deps:(example:string,home:string,platform:NodeJS.Platform='darwin'):VideoDemoOptions=>
    ({host:{runCommand,attachDocker:attach,platform,home,user:{uid:501,gid:20}},log:line=>logs.push(line),now:()=>now,example,
      history:join(dirname(example),'history')})};
}

function packFixture(args: string[]): string {
  const directory = args[args.indexOf('--pack-destination') + 1]!;
  writeFileSync(join(directory, 'runtime-0.1.0.tgz'), 'packed runtime');
  return JSON.stringify([{ filename: 'runtime-0.1.0.tgz' }]);
}

function simulateDockerCommand(args: string[], present: Set<string>, options: {
  daemon?: boolean; digests?: string[] | null;
}): string | undefined {
  switch (args[0]) {
    case 'version':
      if (options.daemon === false) throw Error('no daemon');
      return '29.2.1';
    case 'build':
      if (!args.includes('--target')) assertCoordinatorBuildFiles(args.at(-1)!);
      present.add(args[args.indexOf('--tag') + 1]!);
      return '';
    case 'image': return inspectFixtureImage(args, present, options.digests);
    case 'run':
      if (args.includes('stat')) return '991\n';
  }
}

function assertCoordinatorBuildFiles(directory: string): void {
  const source = join(directory, 'example', 'src', 'render');
  assert.ok(existsSync(join(source, 'render-project.ts')));
  assert.ok(!readdirSync(source).some(name => name.endsWith('.test.ts')));
  assert.ok(!existsSync(join(source, '..', 'config.test.ts')));
}

function inspectFixtureImage(args: string[], present: Set<string>, digests: string[] | null | undefined): string | undefined {
  const image = args.at(-1)!;
  if (args.includes('{{.Id}}')) {
    if (!present.has(image)) throw Error('missing');
    return 'sha256:id';
  }
  if (args.includes('{{json .RepoDigests}}')) return JSON.stringify(digests === undefined ? [image.split(':')[0] + '@' + digest] : digests);
}

test('the bundled sample config works as copied and stages each editor project',async()=>{
  const value=JSON.parse(readFileSync(join(source,'config.example.json'),'utf8'));
  const renderSettings=parseVideoRenderSettings(value,source,{image:'video-editing-moviepy@'+digest});
  assert.equal(renderSettings.project,join(source,'sample'));
  for(const editor of ['moviepy','remotion','hyperframes'] as Editor[]){
    const stage=mkdtempSync(join(tmpdir(),'video-sample-'));
    try{
      const files=await stageInput({...renderSettings,editor,inputs:['make-source.sh','shorts.json','captions.json',editor]},stage);
      assert.ok(files[`${editor}/render.sh`]&&files['make-source.sh']&&files['captions.json'],editor);
      assert.ok(!Object.keys(files).some(name=>name.includes('node_modules')||name.endsWith('.mp4')),'the sample ships no media or packages');
    }finally{rmSync(stage,{recursive:true,force:true});}
  }
});

test('npm run demo builds the images once and runs the sample in the coordinator as you',async()=>{
  const workspaceFixture=workspace(),dockerFixture=docker();try{
    const telemetryFile = join(workspaceFixture.root, 'runs.jsonl');
    assert.equal(await runDemo(['--editor','remotion'],{...dockerFixture.deps(workspaceFixture.example,workspaceFixture.root), telemetryFile}),0);
    const telemetry = JSON.parse(readFileSync(telemetryFile, 'utf8'));
    assert.deepEqual([telemetry.runtime, telemetry.status], ['video-editing', 'succeeded']);
    const builds=dockerFixture.calls.filter(call=>call.args[0]==='build');
    assert.equal(builds.length,2);
    assert.deepEqual(builds[0].args.slice(1,3),['--target','remotion']);
    const args=dockerFixture.attached[0];
    assert.deepEqual(args.slice(args.indexOf('--user'),args.indexOf('--user')+4),['--user','501:20','--group-add','991']);
    assert.ok(args.includes('/var/run/docker.sock:/var/run/docker.sock'));
    assert.match(args[args.indexOf('--image')+1],/^video-editing-remotion@sha256:b{64}$/);
    const mounts=args.flatMap((argument,index)=>argument==='--mount'?[args[index+1]]:[]);
    assert.ok(mounts.some(mount=>mount.includes(join(workspaceFixture.example,'results'))&&mount.includes('"target='+join(workspaceFixture.example,'results')+'"')),'same-path results mount');
    assert.ok(mounts.some(mount=>mount.includes(join(workspaceFixture.example,'sample'))),'the sample is mounted');
    const history=join(workspaceFixture.root,'history');
    assert.ok(mounts.some(mount=>mount.includes('"target='+history+'"')),'the run history is mounted at the same path');
    assert.ok(args.includes('II_RUNTIME_HISTORY_DIR='+history));
    const run=join(workspaceFixture.example,'results',`remotion-${stamp}`);
    assert.deepEqual(readdirSync(join(run,'videos')).sort(),['short-1.mp4','short-2.mp4']);
    assert.ok(!readdirSync(join(workspaceFixture.example,'results')).some(name=>name.startsWith('.')),'the generated config is removed');
    assert.ok(dockerFixture.logs.some(line=>line.includes('Rendered 2 portrait shorts with remotion')));
    // A second run reuses both images; without a run history, the coordinator keeps none.
    await runDemo(['--editor','remotion'],{...dockerFixture.deps(workspaceFixture.example,workspaceFixture.root),history:undefined,now:()=>new Date('2026-11-16T05:00:00Z')});
    assert.equal(dockerFixture.calls.filter(call=>call.args[0]==='build').length,2);
    assert.ok(dockerFixture.attached[1].includes('II_RUNTIME_HISTORY_DISABLED=1'));
    assert.ok(!dockerFixture.attached[1].some(argument=>argument.includes(history)));
  }finally{workspaceFixture.close();}
});

test('a config with an image skips the renderer build; problems are listed together',async()=>{
  const workspaceFixture=workspace(),dockerFixture=docker();try{
    const project=join(workspaceFixture.root,'mine');mkdirSync(project);mkdirSync(join(workspaceFixture.root,'taken'));
    const config=join(workspaceFixture.root,'config.json');
    writeFileSync(config,JSON.stringify({...JSON.parse(readFileSync(join(workspaceFixture.example,'config.example.json'),'utf8')),project:'./mine',output:'./taken',image:'registry.example/mine@'+digest,cpu:99}));
    await assert.rejects(runDemo(['--config',config],dockerFixture.deps(workspaceFixture.example,workspaceFixture.root)),(error:Error)=>error instanceof VideoRenderSettingsError&&/cpu:/.test(error.message)&&!/output/.test(error.message));
    writeFileSync(config,JSON.stringify({...JSON.parse(readFileSync(config,'utf8')),cpu:2}));
    await assert.rejects(runDemo(['--config',config],dockerFixture.deps(workspaceFixture.example,workspaceFixture.root)),/output: .*taken already exists/);
    writeFileSync(config,JSON.stringify({...JSON.parse(readFileSync(config,'utf8')),output:'./new'}));
    assert.equal(await runDemo(['--config',config],dockerFixture.deps(workspaceFixture.example,workspaceFixture.root)),0);
    assert.ok(!dockerFixture.calls.some(call=>call.args.includes('--target')));
    assert.ok(!dockerFixture.attached[0].includes('--image'));
  }finally{workspaceFixture.close();}
});

test('setup mistakes are named in plain words before anything runs',async()=>{
  const workspaceFixture=workspace();try{
    mkdirSync(join(workspaceFixture.root,'elsewhere'));
    await assert.rejects(runDemo(['--editor','premiere'],docker().deps(workspaceFixture.example,workspaceFixture.root)),/--editor: choose moviepy, remotion or hyperframes/);
    await assert.rejects(runDemo(['--editor','moviepy','--config','x.json'],docker().deps(workspaceFixture.example,workspaceFixture.root)),/set "editor" in your config/);
    await assert.rejects(runDemo([],docker({daemon:false}).deps(workspaceFixture.example,workspaceFixture.root)),(error:Error)=>error instanceof VideoDemoError&&/Start Docker Desktop or Colima/.test(error.message));
    await assert.rejects(runDemo([],docker({digests:[]}).deps(workspaceFixture.example,workspaceFixture.root)),/containerd image store/);
    await assert.rejects(runDemo([],docker().deps(workspaceFixture.example,join(workspaceFixture.root,'elsewhere'))),/outside your home directory/);
    const dockerFixture=docker();assert.equal(await runDemo([],dockerFixture.deps(workspaceFixture.example,join(workspaceFixture.root,'elsewhere'),'linux')),0,'Linux has no shared-folder limit');
    const help=docker();assert.equal(await runDemo(['--help'],help.deps(workspaceFixture.example,workspaceFixture.root)),0);assert.match(help.logs[0],/npm run demo -- --editor remotion/);
  }finally{workspaceFixture.close();}
});

test('a failed render reports where to look and exits 1',async()=>{
  const workspaceFixture=workspace(),dockerFixture=docker({status:'failed'});try{
    assert.equal(await runDemo([],dockerFixture.deps(workspaceFixture.example,workspaceFixture.root)),1);
    assert.match(dockerFixture.logs.at(-1)!,/The render failed: Editor command failed.*command\.log and run\.json/);
    assert.ok(!existsSync(join(workspaceFixture.example,'results',`moviepy-${stamp}`,'videos')));
  }finally{workspaceFixture.close();}
});

for(const options of [{exitCode:1},{cleanup:'failed'},{cleanup:'pending'}])
test('a passed record cannot override coordinator failure or incomplete cleanup '+JSON.stringify(options),async()=>{
  const workspaceFixture=workspace(),dockerFixture=docker(options);try{
    assert.equal(await runDemo([],dockerFixture.deps(workspaceFixture.example,workspaceFixture.root)),1);
    assert.ok(!dockerFixture.calls.some(call=>call.command==='tar'));
    assert.ok(!existsSync(join(workspaceFixture.example,'results',`moviepy-${stamp}`,'videos')));
  }finally{workspaceFixture.close();}
});

test('a modified archive is rejected before extraction',async()=>{
  const workspaceFixture=workspace(),dockerFixture=docker({corruptArchive:true});try{
    await assert.rejects(runDemo([],dockerFixture.deps(workspaceFixture.example,workspaceFixture.root)),/archive hash does not match/);
    assert.ok(!dockerFixture.calls.some(call=>call.command==='tar'));
    assert.ok(!existsSync(join(workspaceFixture.example,'results',`moviepy-${stamp}`,'videos')));
  }finally{workspaceFixture.close();}
});
