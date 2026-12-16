// npm run demo [-- --editor moviepy|remotion|hyperframes] [-- --config config.json]
// Builds the renderer and coordinator images on first use, then renders the project
// through the runtime from inside the Linux coordinator, on macOS or Linux alike.
import {existsSync,mkdirSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {dirname,join,relative,resolve,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import { localRunHistory, withRunTelemetry, type RunTelemetryObservation } from '@intelligent-iterations/ii-agent-runtime/runtime';
import { defineVideoRuntime } from './runtime.js';
import {parseVideoRenderSettings,VideoRenderSettingsError,type Editor,type VideoRenderSettings} from './video-render-settings.js';
import {coordinatorImage,rendererImage} from './launcher/render-images.js';
import {VideoDemoError} from './launcher/video-demo-error.js';
import {coordinatorMounts,historyMount,launchRenderCoordinator} from './launcher/docker-coordinator.js';
import {localHost,type VideoEditingHost} from './launcher/video-editing-host.js';
import {extractRenderedVideos} from './launcher/render-artifact.js';
import type {RunRecord} from './render/render-project.js';

const EDITORS:Editor[]=['moviepy','remotion','hyperframes'];
const HELP=`npm run demo                         render the bundled sample with MoviePy
npm run demo -- --editor remotion    the same sample with Remotion (or hyperframes)
npm run demo -- --config config.json your own project; copy config.example.json first

Needs Node 22.16+ and Docker Desktop or Colima. The first run builds the images.`;

export interface VideoDemoOptions {
  host?: VideoEditingHost;
  log?: (line: string) => void;
  now?: () => Date;
  telemetryFile?: string;
  /** The run history the coordinator records each render's journal in; none when left out. */
  history?: string;
  /** Folder holding the sample, configuration, and Dockerfiles. */
  example?: string;
}

export function exampleDirectory():string {
  let directory=dirname(fileURLToPath(import.meta.url));
  while(!existsSync(join(directory,'config.example.json'))){
    const parentDirectory=dirname(directory);
    if(parentDirectory===directory)throw new VideoDemoError('Run npm run demo from the video-editing example.');
    directory=parentDirectory;
  }
  return directory;
}

interface DemoArguments { editor?: Editor; config?: string; help?: boolean }

function parse(argv: string[]): DemoArguments {
  const demoArguments: DemoArguments = {};
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === '--help' || flag === '-h') {
      demoArguments.help = true;
      continue;
    }
    applyOption(demoArguments, flag, value);
    index++;
  }
  if (demoArguments.editor && demoArguments.config)
    throw new VideoRenderSettingsError(['--editor applies to the bundled sample; set "editor" in your config instead.']);
  return demoArguments;
}

function applyOption(demoArguments: DemoArguments, flag: string | undefined, value: string | undefined): void {
  if (flag === '--editor') {
    if (!EDITORS.includes(value as Editor)) throw new VideoRenderSettingsError(['--editor: choose moviepy, remotion or hyperframes.']);
    demoArguments.editor = value as Editor;
  } else if (flag === '--config' && value) {
    demoArguments.config = value;
  } else {
    throw new VideoRenderSettingsError([`Unknown option ${flag}; see npm run demo -- --help.`]);
  }
}

// Local time, as you'd read it on your clock.
const stamp=(date:Date)=>{const two=(number:number)=>String(number).padStart(2,'0');
  return `${date.getFullYear()}${two(date.getMonth()+1)}${two(date.getDate())}-${two(date.getHours())}${two(date.getMinutes())}${two(date.getSeconds())}`;};

/** The run's configuration file, and whether the demo wrote it (the bundled sample) and should remove it. */
function prepareConfig(example:string,options:{editor?:Editor;config?:string},now:Date):{path:string;generated:boolean} {
  if(options.config){
    const path=resolve(options.config);
    if(!existsSync(path))throw new VideoRenderSettingsError([`config: ${path} does not exist; copy config.example.json first.`]);
    return {path,generated:false};
  }
  const value=JSON.parse(readFileSync(join(example,'config.example.json'),'utf8'));
  const editor:Editor=options.editor??value.editor;
  const name=`${editor}-${stamp(now)}`;
  mkdirSync(join(example,'results'),{recursive:true});
  const path=join(example,'results',`.${name}.json`);
  writeFileSync(path,JSON.stringify({...value,editor,project:'../sample',output:`./${name}`,
    inputs:['make-source.sh','shorts.json','captions.json',editor],command:['sh',`${editor}/render.sh`]},null,2)+'\n',{mode:0o600});
  return {path,generated:true};
}

interface DemoRender {
  path: string;
  example: string;
  editor: Editor;
  suppliedImage: boolean;
  settings: VideoRenderSettings;
}
type RunPrinter = (line: string) => void;
type DeliveredRun = Pick<RunRecord, 'runId' | 'status' | 'cleanup' | 'error' | 'artifact' | 'media'>;

export async function runDemo(argv: string[], {
  host = localHost, log = console.log, now = () => new Date(), example, telemetryFile = process.env.II_TELEMETRY_FILE, history,
}: VideoDemoOptions = {}): Promise<number> {
  const options = parse(argv);
  if (options.help) {
    log(HELP);
    return 0;
  }
  const exampleRoot = example ?? exampleDirectory();
  const { path, generated } = prepareConfig(exampleRoot, options, now());
  try {
    const render = readRender(path, exampleRoot);
    // The coordinator it starts records the render in the run history, so this launch keeps no journal of its own.
    const runtime = defineVideoRuntime(render.settings, { file: telemetryFile, history: false });
    return await withRunTelemetry(runtime.telemetry, { runtime: runtime.name }, telemetry => runRender(render, { host, log, history }, telemetry));
  } finally {
    if (generated) rmSync(path, { force: true });
  }
}

function readRender(path: string, example: string): DemoRender {
  const value = readSettingsFile(path);
  // Validate every setting before building container images.
  const editor = EDITORS.includes(value.editor as Editor) ? value.editor as Editor : 'moviepy';
  const suppliedImage = typeof value.image === 'string';
  const image = typeof value.image === 'string' ? value.image : `video-editing-${editor}@sha256:${'0'.repeat(64)}`;
  const settings = parseVideoRenderSettings(value, dirname(path), { image });
  verifyDirectories(settings);
  return { path, example, editor, suppliedImage, settings };
}

function readSettingsFile(path: string): Record<string, unknown> {
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch (error) { throw new VideoRenderSettingsError([`config: ${path} is not valid JSON (${(error as Error).message}).`]); }
}

function verifyDirectories(settings: VideoRenderSettings): void {
  const problems: string[] = [];
  if (!existsSync(settings.project)) problems.push(`project: ${settings.project} does not exist.`);
  if (existsSync(settings.output)) problems.push(`output: ${settings.output} already exists; choose a new directory (results are never overwritten).`);
  else if (!existsSync(dirname(settings.output))) problems.push(`output: create the parent directory ${dirname(settings.output)} first.`);
  if (problems.length) throw new VideoRenderSettingsError(problems);
}

interface RenderOutput { host: VideoEditingHost; log: RunPrinter; history?: string }

async function runRender(render: DemoRender, output: RenderOutput, telemetry: RunTelemetryObservation): Promise<number> {
  const status = startCoordinator(render, output);
  const { settings, editor } = render;
  const recordPath = join(settings.output, 'run.json');
  if (!existsSync(recordPath)) {
    telemetry.setStatus('failed');
    return status || 1;
  }
  const record = JSON.parse(readFileSync(recordPath, 'utf8')) as DeliveredRun;
  const shown = (path: string) => displayPath(path, output.host.home);
  if (status !== 0 || record.status !== 'passed' || record.cleanup !== 'confirmed') {
    telemetry.setStatus('failed');
    output.log(`The render failed: ${(record.error ?? 'see run.json').replace(/\.$/, '')}. Cleanup ${record.cleanup}. Details: ${shown(settings.output)}/command.log and run.json.`);
    return 1;
  }
  const videos = await extractRenderedVideos(settings.output, { maxOutputMiB: settings.maxOutputMiB, artifact: record.artifact }, output.host.runCommand);
  printResults(record, { editor, videos, recordPath }, { log: output.log, shown });
  return 0;
}

function startCoordinator({ settings, path, editor, example, suppliedImage }: DemoRender, { host, log, history: requested }: RenderOutput): number {
  const history = historyMount(host, requested, log);
  const mounts = coordinatorMounts(host, { configPath: path, project: settings.project, output: settings.output, history });
  const image = suppliedImage ? undefined : rendererImage(host.runCommand, { example, editor }, log);
  const coordinator = coordinatorImage(host.runCommand, example, log);
  log(`Rendering ${displayPath(settings.project, host.home)} with ${editor} in an offline worker (${settings.cpu} CPUs, ${settings.memoryMiB} MiB, ${settings.timeoutSeconds}s limit)...`);
  return launchRenderCoordinator(host, { coordinator, mounts, configPath: path, image, history });
}

function displayPath(path: string, home: string): string {
  const fromHere = relative(process.cwd(), path);
  if (!fromHere.startsWith('..')) return fromHere || '.';
  return path === home || path.startsWith(home + sep) ? '~/' + relative(home, path) : path;
}

function printResults(record: DeliveredRun, { editor, videos, recordPath }: {
  editor: Editor; videos: string; recordPath: string;
}, { log, shown }: { log: RunPrinter; shown(path: string): string }): void {
  const files = record.media?.videos ?? [];
  const count = files.length;
  log(`Rendered ${count} portrait ${count === 1 ? 'short' : 'shorts'} with ${editor}; validation passed and cleanup was confirmed (run ${record.runId}).`);
  for (const video of files) log('  ' + shown(join(videos, video.file)));
  log(`Run record: ${shown(recordPath)}`);
}

if(process.argv[1]&&fileURLToPath(import.meta.url)===realpathSync(process.argv[1])){
  // The coordinator records each render in this example's run history, which the console reads.
  Promise.resolve().then(()=>runDemo(process.argv.slice(2),{history:localRunHistory(exampleDirectory())})).then(code=>{process.exitCode=code;},error=>{
    console.error(error instanceof VideoRenderSettingsError||error instanceof VideoDemoError?error.message:
      'The demo stopped unexpectedly. Check that Docker is running, then try again.');
    process.exitCode=1;
  });
}
