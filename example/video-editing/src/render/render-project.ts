import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DockerTargetCheckpoint, ExecutionTarget, Worker } from '@intelligent-iterations/ii-agent-runtime/pipeline';
import { VideoRenderSettingsError, type VideoRenderSettings } from '../video-render-settings.js';
import type { VideoWorkerRole } from '../runtime.js';
import { stageInput } from './stage-render-input.js';
import { createRenderExecution, type TargetFactory } from './render-execution.js';
import { captureCandidate, prepareVideoArchive, publishVideoArchive, verifyVideoProof,
  type CandidateArchive, type RenderBudget, type Video } from './render-artifacts.js';

export interface RunRecord {
  runId:string;phase:string;editor:string;status:'started'|'passed'|'failed';cleanup:'pending'|'confirmed'|'failed';
  configuration:VideoRenderSettings;inputs:Record<string,{bytes:number;sha256:string}>;checkpoints:DockerTargetCheckpoint[];
  startedAt:string;finishedAt?:string;artifact?:{file:string;bytes:number;sha256:string};
  media?:{videos:Video[];archive_bytes:number};error?:string;
}

interface RenderRun {
  settings: VideoRenderSettings;
  archive: CandidateArchive;
  budget: RenderBudget;
  deadlineMs: number;
  input: string;
  record?: RunRecord;
  target?: ExecutionTarget;
}

export async function renderProject(settings: VideoRenderSettings, targetFactory?: TargetFactory,
  signal: AbortSignal = new AbortController().signal): Promise<RunRecord> {
  const run = beginRun(settings, signal);
  try {
    const execution = await initializeRun(run, targetFactory);
    const renderer = await provision(run, execution, 'renderer');
    await renderCandidates(run, renderer);
    const candidate = await captureCandidate(renderer, run.archive, run.budget);
    // Terminate all renderer processes before coordinator validation.
    await run.target!.close();
    delete run.target;
    await validateAndPublish(run, execution, candidate);
  } catch (error) {
    if (!run.record) throw error;
    run.record.status = 'failed';
    run.record.error = failureMessage(error, signal);
  } finally {
    await finishRun(run);
  }
  return run.record!;
}

function beginRun(settings: VideoRenderSettings, signal: AbortSignal): RenderRun {
  const stage = mkdtempSync(join(tmpdir(), 'video-project-'));
  const deadlineMs = Date.now() + settings.timeoutSeconds * 1_000;
  const budget = { signal, timeout(maximum: number) {
    signal.throwIfAborted();
    const remaining = deadlineMs - Date.now() - 30_000;
    if (remaining < 1_000) throw Error('Render deadline reached; increase timeoutSeconds.');
    return Math.min(maximum, remaining);
  } };
  return { settings, deadlineMs, budget, input: join(stage, 'input'),
    archive: { stage, partial: join(settings.output, 'videos.tar.part'), maxBytes: settings.maxOutputMiB * 1_048_576,
      expectedVideos: settings.expectedVideos } };
}

async function initializeRun(run: RenderRun, factory: TargetFactory | undefined): Promise<ReturnType<typeof createRenderExecution>> {
  const { input, settings, budget, deadlineMs } = run;
  mkdirSync(input, { mode: 0o700 });
  const inputs = await stageInput(settings, input, { deadlineMs: Math.min(deadlineMs - 30_000, Date.now() + 30_000), signal: budget.signal });
  try { mkdirSync(settings.output, { mode: 0o700 }); }
  catch {
    throw new VideoRenderSettingsError(['output: choose a new directory with an existing writable parent; existing results are never overwritten.']);
  }
  const runtimeStateDirectory = join(settings.output, 'runtime-state');
  mkdirSync(runtimeStateDirectory, { mode: 0o700 });
  const record: RunRecord = { runId: randomUUID(), phase: 'provisioning', editor: settings.editor, status: 'started',
    cleanup: 'pending', configuration: settings, inputs, checkpoints: [], startedAt: new Date().toISOString() };
  run.record = record;
  saveRecord(record);
  return createRenderExecution({ settings, runtimeStateDirectory, inputs,
    checkpoint: async value => { record.checkpoints.push(value); saveRecord(record); } }, factory);
}

async function provision(run: RenderRun, execution: ReturnType<typeof createRenderExecution>, role: VideoWorkerRole): Promise<Worker> {
  run.budget.timeout(1_000);
  const target = execution.createTarget();
  run.target = target;
  return target.provision(execution.resourcesFor(role), { deadlineMs: run.deadlineMs, signal: run.budget.signal });
}

async function renderCandidates(run: RenderRun, worker: Worker): Promise<void> {
  const { settings, budget, archive } = run;
  const record = run.record!;
  setPhase(record, 'loading');
  await worker.load(run.input);
  // Both workers remain offline throughout their lifetimes.
  const workspace = "from pathlib import Path;[Path('/workspace/'+p).mkdir(exist_ok=True) for p in ['tmp','home']]";
  await worker.run({ command: 'python3', args: ['-I', '-c', workspace], timeoutMs: budget.timeout(10_000),
    maxOutputBytes: 1_024, signal: budget.signal });
  setPhase(record, 'rendering');
  const editorTimeout = (settings.timeoutSeconds - Math.min(300, settings.timeoutSeconds / 3)) * 1_000;
  const rendered = JSON.parse(await runScript(worker, budget, { file: 'render.py', args: settings.command,
    timeoutMs: editorTimeout, maxOutputBytes: 1_024 })) as { exit_code?: number };
  const log = await worker.run({ command: 'cat', args: ['/workspace/render.log'], timeoutMs: budget.timeout(10_000),
    maxOutputBytes: 1_048_576, signal: budget.signal });
  writeFileSync(join(settings.output, 'command.log'), log, { mode: 0o600 });
  if (rendered.exit_code !== 0) throw Error('Editor command failed; see command.log.');
  setPhase(record, 'collecting');
  const collected = outcome(await runScript(worker, budget, { file: 'collect.py', args: collectionLimits(archive),
    timeoutMs: 30_000, maxOutputBytes: 32_768 }));
  if (collected.ok !== true) throw Error(collectionProblem(collected, settings));
}

async function validateAndPublish(run: RenderRun, execution: ReturnType<typeof createRenderExecution>, candidate: string): Promise<void> {
  const { budget, settings, archive } = run;
  const record = run.record!;
  setPhase(record, 'validation');
  const { accepted, directory } = await prepareVideoArchive(candidate, archive, budget);
  // The validator receives only coordinator-approved regular MP4 bytes.
  const worker = await provision(run, execution, 'validator');
  await worker.load(directory);
  const proof = outcome(await runScript(worker, budget, { file: 'export.py', args: collectionLimits(archive),
    timeoutMs: 150_000, maxOutputBytes: 65_536 }));
  if (typeof proof.error === 'string') throw Error(validationProblem(proof, accepted.videos.map(video => video.file), settings));
  verifyVideoProof(proof.videos, accepted.videos);
  record.media = { videos: proof.videos, archive_bytes: accepted.archive_bytes };
  record.artifact = await publishVideoArchive(archive, { directory: settings.output, bytes: accepted.archive_bytes }, budget);
  record.status = 'passed';
  record.phase = 'complete';
}

function collectionLimits(archive: CandidateArchive): string[] {
  return [String(archive.maxBytes), String(archive.expectedVideos)];
}

function runScript(worker: Worker, budget: RenderBudget, script: {
  file: 'render.py' | 'collect.py' | 'export.py'; args: readonly string[]; timeoutMs: number; maxOutputBytes: number;
}): Promise<string> {
  const source = readFileSync(new URL(`./${script.file}`, import.meta.url), 'utf8');
  return worker.run({ command: 'python3', args: ['-I', '-c', source, ...script.args], timeoutMs: budget.timeout(script.timeoutMs),
    maxOutputBytes: script.maxOutputBytes, signal: budget.signal });
}

function saveRecord(record: RunRecord): void {
  writeFileSync(join(record.configuration.output, 'run.json'), JSON.stringify(record, null, 2) + '\n', { mode: 0o600 });
}

function setPhase(record: RunRecord, phase: RunRecord['phase']): void {
  record.phase = phase;
  saveRecord(record);
}

async function finishRun({ target, record, archive }: RenderRun): Promise<void> {
  try {
    await target?.close();
    if (record) record.cleanup = 'confirmed';
  } catch {
    if (record) {
      record.cleanup = 'failed';
      record.status = 'failed';
      record.error = 'Runtime cleanup failed; retain run.json and runtime-state for recovery';
    }
  }
  // The record exists only after this run created the output directory.
  if (record) rmSync(archive.partial, { force: true });
  rmSync(archive.stage, { recursive: true, force: true });
  if (record) {
    record.finishedAt = new Date().toISOString();
    saveRecord(record);
  }
}

function failureMessage(error: unknown, signal: AbortSignal): string {
  if (signal.aborted) return 'Render cancelled';
  return error instanceof Error ? error.message : 'Video render failed';
}

const outcome=(text:string):Record<string,unknown>=>{
  try{const value=JSON.parse(text);return value&&typeof value==='object'&&!Array.isArray(value)?value:{};}catch{return {};}
};
const videos=(videoCount:number)=>videoCount===1?'1 MP4':`${videoCount} MP4s`;
// The renderer worker ran project code, so only known codes and integers are used from its output.
function collectionProblem(collectionResult:Record<string,unknown>,settings:VideoRenderSettings):string {
  const found=collectionResult.found;
  switch(collectionResult.error){
    case 'no-out':return 'Your command must write its videos into an out/ folder at the project root; create it first, for example with mkdir -p out.';
    case 'too-few':return Number.isSafeInteger(found)?`Your command wrote ${videos(found as number)} to out/, but expectedVideos is ${settings.expectedVideos}.`:'Video collection failed';
    case 'too-many':return `Your command wrote more than ${videos(settings.expectedVideos)} to out/; set expectedVideos to the number it writes.`;
    case 'not-regular':return 'The MP4s in out/ must be regular files, not links or folders.';
    case 'too-large':return `The MP4s in out/ are larger than maxOutputMiB (${settings.maxOutputMiB} MiB) in total.`;
    default:return 'Video collection failed';
  }
}
// The validator never runs project code; file names are still checked against the accepted set.
function validationProblem(validationResult:Record<string,unknown>,accepted:string[],settings:VideoRenderSettings):string {
  const file=typeof validationResult.file==='string'&&accepted.includes(validationResult.file)?validationResult.file:'A video';
  const number=(value:unknown)=>typeof value==='number'&&Number.isFinite(value)?value:undefined;
  const [width,height,seconds]=[number(validationResult.width),number(validationResult.height),number(validationResult.seconds)];
  switch(validationResult.error){
    case 'landscape':return `${file} is ${width}×${height}; videos must be portrait (taller than wide), for example 1080×1920.`;
    case 'no-audio':return `${file} has no audio stream; add one, even silence.`;
    case 'duration':return `${file} lasts ${seconds} seconds; each video must last more than 0 and at most 180 seconds.`;
    case 'no-video':return `${file} has no video stream.`;
    case 'unreadable':return `${file} is not a readable video file.`;
    case 'decode':return `${file} failed a full FFmpeg decode; re-encode it, for example as H.264 with AAC audio.`;
    case 'too-large':return `The videos are larger than maxOutputMiB (${settings.maxOutputMiB} MiB) in total.`;
    default:return 'Invalid export proof';
  }
}
