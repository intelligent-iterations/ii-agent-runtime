import { createHash } from 'node:crypto';
import { createReadStream, lstatSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { VideoDemoError } from './video-demo-error.js';
import type { RunHostCommand } from './video-editing-host.js';
import type { RunRecord } from '../render/render-project.js';

type RenderArchive = NonNullable<RunRecord['artifact']>;

export async function extractRenderedVideos(outputDirectory: string,
  { maxOutputMiB, artifact }: { maxOutputMiB: number; artifact: RunRecord['artifact'] }, runCommand: RunHostCommand): Promise<string> {
  const archive = join(outputDirectory, 'videos.tar');
  if (!validArchiveProof(artifact, (maxOutputMiB + 1) * 1_048_576))
    throw new VideoDemoError('The export has no valid archive proof; retain run.json and render again.');
  await verifyArchive(archive, artifact);

  // The coordinator rebuilt this archive from validated, uniquely named regular MP4s.
  const videos = join(outputDirectory, 'videos');
  mkdirSync(videos);
  runCommand('tar', ['-xmf', archive, '-C', videos]);
  return videos;
}

function validArchiveProof(artifact: RunRecord['artifact'], limit: number): artifact is RenderArchive {
  return !!artifact && artifact.file === 'videos.tar' && Number.isSafeInteger(artifact.bytes) && artifact.bytes >= 1
    && !(artifact.bytes > limit) && /^[a-f0-9]{64}$/.test(artifact.sha256);
}

async function verifyArchive(path: string, { bytes: expectedBytes, sha256 }: RenderArchive): Promise<void> {
  const info = lstatSync(path);
  if (!info.isFile() || info.nlink !== 1 || info.size !== expectedBytes) throw changedArchive();
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(path)) {
    bytes += chunk.length;
    if (bytes > expectedBytes) throw changedArchive();
    hash.update(chunk);
  }
  if (bytes !== expectedBytes || hash.digest('hex') !== sha256)
    throw new VideoDemoError('The exported archive hash does not match run.json; render again.');
}

function changedArchive(): VideoDemoError {
  return new VideoDemoError('The exported archive changed; retain run.json and render again.');
}
