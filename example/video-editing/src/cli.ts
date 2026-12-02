// Runs inside the coordinator container that npm run demo starts, or directly on a Linux
// host with OpenTofu, Python 3.11+ and the Docker CLI: node dist/src/cli.js --config config.json
import {readFileSync} from 'node:fs';
import {dirname,relative,resolve} from 'node:path';
import { withRunTelemetry } from '@intelligent-iterations/ii-agent-runtime/runtime';
import {parseVideoRenderSettings,VideoRenderSettingsError} from './video-render-settings.js';
import {renderProject} from './render/render-project.js';
import { defineVideoRuntime } from './runtime.js';
const args=process.argv.slice(2);
if(args.length===1&&args[0]==='--help'){
 console.log('npm run demo -- --config config.json\nRun a prepared HyperFrames, Remotion or MoviePy project in an explicit Docker runtime.\nEditor images, project files and commands are supplied by you; no model or account credential is sent to the worker.');
}else{
 try{
  const image=args.length===4&&args[2]==='--image'?args[3]:undefined;
  if(!(args.length===2||image)||args[0]!=='--config')throw new VideoRenderSettingsError(['Use npm run demo -- --config config.json; see --help.']);
  const path=resolve(args[1]);let value:unknown;
  try{value=JSON.parse(readFileSync(path,'utf8'));}catch{throw new VideoRenderSettingsError(['config: supply a readable JSON file; copy config.example.json first.']);}
  const settings=parseVideoRenderSettings(value,dirname(path),{image});
  const controller=new AbortController();
  const cancel=()=>controller.abort();
  process.once('SIGINT',cancel);process.once('SIGTERM',cancel);
  let result;
  try {
    const runtime = defineVideoRuntime(settings, process.env.II_TELEMETRY_FILE);
    result = await withRunTelemetry(runtime.telemetry, { runtime: runtime.name, signal: controller.signal }, async telemetry => {
      const record = await renderProject(settings, undefined, controller.signal);
      if (record.status !== 'passed') telemetry.setStatus(controller.signal.aborted ? 'cancelled' : 'failed');
      return record;
    });
  }
  finally{process.off('SIGINT',cancel);process.off('SIGTERM',cancel);}
  // Relative to the config's folder, so shared logs don't reveal your home path.
  console.log(JSON.stringify({runId:result.runId,editor:result.editor,status:result.status,cleanup:result.cleanup,output:relative(dirname(path),settings.output)||'.',videos:result.media?.videos.length??0}));
  if(result.status!=='passed')process.exitCode=1;
 }catch(error){console.error(error instanceof VideoRenderSettingsError?error.message:'Unable to render the project. Check its files, editor image, Docker socket and OpenTofu installation.');process.exitCode=1;}
}
