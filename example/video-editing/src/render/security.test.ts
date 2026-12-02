import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,readFileSync,existsSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {tarBuffer} from '../../test/tar-fixture.js';

function fixture(){
 const root=mkdtempSync(join(tmpdir(),'video-security-'));
 return {root,close:()=>rmSync(root,{recursive:true,force:true})};
}

const cases:[string,Parameters<typeof tarBuffer>[0]][]=[
 ['parent traversal',[{name:'../outside.mp4',data:Buffer.from('x')}]],
 ['absolute path',[{name:'/outside.mp4',data:Buffer.from('x')}]],
 ['nested member',[{name:'nested/short.mp4',data:Buffer.from('x')}]],
 ['Windows separator',[{name:'..\\outside.mp4',data:Buffer.from('x')}]],
 ['Python module',[{name:'json.py',data:Buffer.from('x')}]],
 ['symlink',[{name:'short.mp4',type:'2',link:'../outside'}]],
 ['hardlink',[{name:'short.mp4',type:'1',link:'../outside'}]],
 ['directory',[{name:'short.mp4',type:'5'}]],
 ['oversized member',[{name:'short.mp4',size:1048577}]],
 ['empty video',[{name:'short.mp4'}]],
 ['duplicate name',[{name:'short.mp4',data:Buffer.from('a')},{name:'short.mp4',data:Buffer.from('b')}]],
 ['case collision',[{name:'Short.mp4',data:Buffer.from('a')},{name:'short.mp4',data:Buffer.from('b')}]],
];
for(const [name,entries] of cases)test('archive boundary rejects '+name,()=>{
 const workspaceFixture=fixture();try{
  const source=join(workspaceFixture.root,'candidate.tar');writeFileSync(source,tarBuffer(entries));
  const result=spawnSync('python3',['-I',fileURLToPath(new URL('./archive.py',import.meta.url)),source,join(workspaceFixture.root,'clean'),join(workspaceFixture.root,'result.tar'),'1048576',name.includes('duplicate')||name.includes('collision')?'2':'1'],{encoding:'utf8',timeout:10000});
  assert.notEqual(result.status,0);assert.ok(!existsSync(join(workspaceFixture.root,'result.tar')));assert.ok(!existsSync(join(workspaceFixture.root,'outside.mp4')));
 }finally{workspaceFixture.close();}
});
test('archive rebuilding drops metadata and ignores workspace Python modules',()=>{
 const workspaceFixture=fixture();try{
  const source=join(workspaceFixture.root,'candidate.tar');writeFileSync(source,tarBuffer([{name:'short.mp4',data:Buffer.from('video')}]))
  writeFileSync(join(workspaceFixture.root,'json.py'),"raise RuntimeError('workspace module loaded')\n");
  const stdout=execFileSync('python3',['-I',fileURLToPath(new URL('./archive.py',import.meta.url)),source,join(workspaceFixture.root,'clean'),join(workspaceFixture.root,'result.tar'),'1048576','1'],{cwd:workspaceFixture.root,encoding:'utf8',timeout:10000});
  const proof=JSON.parse(stdout);assert.equal(proof.videos[0].file,'short.mp4');assert.equal(proof.videos[0].bytes,5);
  assert.equal(readFileSync(join(workspaceFixture.root,'clean','out','short.mp4'),'utf8'),'video');
  assert.ok(existsSync(join(workspaceFixture.root,'result.tar')));
 }finally{workspaceFixture.close();}
});
test('MP4 validation runs with isolated imports even in a poisoned workspace',()=>{
 const workspaceFixture=fixture();try{
  writeFileSync(join(workspaceFixture.root,'json.py'),"import os\nopen('bypassed','w').write('yes')\nos._exit(0)\n");
  const source=readFileSync(new URL('./export.py',import.meta.url),'utf8').replace("Path('/workspace/repository/out')",'Path(sys.argv[3])');
  const result=spawnSync('python3',['-I','-c',source,'1048576','1',join(workspaceFixture.root,'missing')],{cwd:workspaceFixture.root,encoding:'utf8',timeout:10000});
  assert.equal(result.status,0);assert.deepEqual(JSON.parse(result.stdout),{error:'no-out'});assert.ok(!existsSync(join(workspaceFixture.root,'bypassed')));
 }finally{workspaceFixture.close();}
});
