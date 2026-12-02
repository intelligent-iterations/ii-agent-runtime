import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createReadStream, createWriteStream, renameSync } from 'node:fs';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { Worker } from '@intelligent-iterations/ii-agent-runtime/pipeline';

export interface Video {file:string;bytes:number;sha256:string;width?:number;height?:number;duration_s?:number;audio?:boolean;full_decode?:string}

export interface VideoArchive { videos: Video[]; archive_bytes: number }
export interface RenderBudget { signal: AbortSignal; timeout(maximum: number): number }
export interface CandidateArchive {
  stage: string;
  partial: string;
  maxBytes: number;
  expectedVideos: number;
}

const execute = promisify(execFile);

export async function captureCandidate(worker: Worker, archive: CandidateArchive, budget: RenderBudget): Promise<string> {
  if (!worker.open) throw Error('Execution target does not support bounded output streaming');
  const cap = archive.maxBytes + 1_048_576;
  const candidate = join(archive.stage, 'candidate.tar');
  const session = await worker.open({ command: 'cat', args: ['/workspace/candidates.tar'], timeoutMs: budget.timeout(120_000),
    maxInputBytes: 1, maxOutputBytes: cap, signal: budget.signal });
  try {
    session.end();
    const completion = session.completion.then(result => ({ result }), error => ({ error }));
    await pipeline(Readable.from(session.output), sizeMeter(cap), createWriteStream(candidate, { flags: 'wx', mode: 0o600 }),
      { signal: budget.signal });
    const finished = await completion;
    if ('error' in finished) throw finished.error;
    if (finished.result.exitCode !== 0) throw Error('Video export failed');
    return candidate;
  } finally {
    await session.close();
  }
}

function sizeMeter(cap: number): Transform {
  let received = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      received += chunk.length;
      if (received > cap) {
        callback(Error('Export exceeds size limit'));
        return;
      }
      callback(null, chunk);
    },
  });
}

export async function prepareVideoArchive(candidate: string, archive: CandidateArchive,
  budget: RenderBudget): Promise<{ directory: string; accepted: VideoArchive }> {
  const { stage, partial, maxBytes, expectedVideos } = archive;
  const directory = join(stage, 'validation');
  try {
    const script = fileURLToPath(new URL('./archive.py', import.meta.url));
    const { stdout } = await execute('python3', ['-I', script, candidate, directory, partial, String(maxBytes), String(expectedVideos)],
      { cwd: stage, timeout: budget.timeout(30_000), maxBuffer: 65_536, killSignal: 'SIGKILL', signal: budget.signal });
    return { directory, accepted: JSON.parse(stdout) as VideoArchive };
  } catch {
    throw Error('Unsafe or invalid candidate archive');
  }
}

export function verifyVideoProof(videos: unknown, expected: Video[]): asserts videos is Video[] {
  if (!Array.isArray(videos) || videos.length !== expected.length) throw Error('Invalid export proof');
  for (const video of expected) {
    const matches = videos.filter(value => value?.file === video.file);
    if (matches.length !== 1 || !hasValidProof(matches[0], video)) throw Error('Invalid export proof');
  }
}

function hasValidProof(proof: Video, expected: Video): boolean {
  return proof.bytes === expected.bytes && proof.sha256 === expected.sha256
    && isPortrait(proof) && isShortVideo(proof.duration_s) && proof.audio === true && proof.full_decode === 'passed';
}

function isPortrait({ width, height }: Video): boolean {
  return typeof width === 'number' && typeof height === 'number' && Number.isSafeInteger(width)
    && Number.isSafeInteger(height) && width > 0 && height > width;
}

function isShortVideo(seconds: number | undefined): boolean {
  return typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0 && seconds <= 180;
}

export async function publishVideoArchive(archive: CandidateArchive, output: { directory: string; bytes: number },
  budget: RenderBudget): Promise<{ file: string; bytes: number; sha256: string }> {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(archive.partial)) {
    budget.timeout(1_000);
    bytes += chunk.length;
    hash.update(chunk);
  }
  if (bytes !== output.bytes) throw Error('Video export failed');
  const file = 'videos.tar';
  renameSync(archive.partial, join(output.directory, file));
  return { file, bytes, sha256: hash.digest('hex') };
}
