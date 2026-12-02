import { constants, type Stats } from 'node:fs';
import { lstat, mkdir, open, opendir, realpath, type FileHandle } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join, relative } from 'node:path';
import { VideoRenderSettingsError, type VideoRenderSettings } from '../video-render-settings.js';

interface StagingDeadline { deadlineMs: number; signal: AbortSignal }
interface StagedFile { bytes: number; sha256: string }
interface StagingArea {
  root: string;
  destination: string;
  limits: { maxBytes: number; deadline: StagingDeadline };
  files: Record<string, StagedFile>;
  seen: Set<string>;
  totalBytes: number;
  entries: number;
  fileCount: number;
}
interface SourceFile { source: string; name: string; initial: Stats }

// Count every encountered entry, including excluded files and empty directories.
const MAX_ENTRIES = 4_096;
const MAX_DEPTH = 32;
const MAX_FILES = 2_048;
const CHUNK_BYTES = 65_536;

export async function stageInput(settings: VideoRenderSettings, destination: string,
  deadline: StagingDeadline = { deadlineMs: Date.now() + 30_000, signal: new AbortController().signal },
): Promise<Record<string, StagedFile>> {
  assertActive(deadline);
  const root = await projectRoot(settings.project);
  const area: StagingArea = { root, destination, limits: { maxBytes: settings.maxInputMiB * 1_048_576, deadline },
    files: Object.create(null), seen: new Set(), totalBytes: 0, entries: 0, fileCount: 0 };
  for (const name of settings.inputs) await stageNamedInput(name, area);
  assertActive(deadline);
  if (!area.fileCount) throw new VideoRenderSettingsError(['inputs: no shareable files were selected.']);
  return area.files;
}

async function projectRoot(project: string): Promise<string> {
  try { return await realpath(project); }
  catch { throw new VideoRenderSettingsError(['project: choose an existing, readable directory.']); }
}

async function stageNamedInput(name: string, area: StagingArea): Promise<void> {
  try {
    await visit(join(area.root, name), 0, area);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      throw new VideoRenderSettingsError([`inputs: missing ${name}; correct project or inputs.`]);
    throw error;
  }
}

async function visit(source: string, depth: number, area: StagingArea): Promise<void> {
  assertActive(area.limits.deadline);
  if (++area.entries > MAX_ENTRIES || depth > MAX_DEPTH)
    throw new VideoRenderSettingsError(['inputs: project exceeds 4096 visited entries or 32 directory levels.']);
  const name = relative(area.root, source);
  if (area.seen.has(name)) return;
  area.seen.add(name);
  if (excluded(name)) return;
  const initial = await lstat(source);
  if (initial.isSymbolicLink()) throw new VideoRenderSettingsError([`inputs: symbolic links are not accepted: ${name}`]);
  if (await realpath(source) !== source) throw new VideoRenderSettingsError([`inputs: path traverses a symbolic link: ${name}`]);
  if (initial.isDirectory()) {
    // opendir streams entries without allocating a full directory listing.
    const directory = await opendir(source);
    for await (const entry of directory) await visit(join(source, entry.name), depth + 1, area);
    return;
  }
  await stageFile({ source, name, initial }, area);
}

function excluded(name: string): boolean {
  return name.split('/').some(part => part.startsWith('.'))
    || /(?:\.pem|\.key|\.p12|credentials\.json|id_rsa|id_ed25519)$/i.test(name);
}

async function stageFile({ source, name, initial }: SourceFile, area: StagingArea): Promise<void> {
  if (!isSingleLinkFile(initial)) throw new VideoRenderSettingsError([`inputs: expected an ordinary single-link file: ${name}`]);
  if (area.totalBytes + initial.size > area.limits.maxBytes || area.fileCount >= MAX_FILES)
    throw new VideoRenderSettingsError(['inputs: project exceeds maxInputMiB or 2048 files; select fewer inputs.']);

  const input = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await input.stat();
    if (!sameFile(before, initial)) throw changedFile(name);
    const staged = await copyFile(input, { name, before, path: join(area.destination, name) }, area);
    area.totalBytes += staged.bytes;
    area.fileCount++;
    area.files[name] = staged;
  } finally {
    await input.close();
  }
}

async function copyFile(sourceFile: FileHandle, target: { name: string; before: Stats; path: string },
  area: StagingArea): Promise<StagedFile> {
  await mkdir(dirname(target.path), { recursive: true, mode: 0o700 });
  const output = await open(target.path, 'wx', 0o600);
  try {
    const maxBytes = Math.min(target.before.size, area.limits.maxBytes - area.totalBytes);
    const file = await copyContents({ input: sourceFile, output }, { name: target.name, size: target.before.size, maxBytes }, area.limits.deadline);
    if (!matchesCopiedFile(target.before, await sourceFile.stat(), file.bytes)) throw changedFile(target.name);
    return file;
  } finally {
    await output.close();
  }
}

async function copyContents({ input, output }: { input: FileHandle; output: FileHandle },
  source: { name: string; size: number; maxBytes: number }, deadline: StagingDeadline): Promise<StagedFile> {
  const hash = createHash('sha256');
  const buffer = Buffer.alloc(CHUNK_BYTES);
  let bytes = 0;
  for (;;) {
    assertActive(deadline);
    const { bytesRead } = await input.read(buffer, 0, Math.min(buffer.length, source.size - bytes + 1), null);
    if (!bytesRead) break;
    bytes += bytesRead;
    if (bytes > source.maxBytes) throw changedFile(source.name);
    const chunk = buffer.subarray(0, bytesRead);
    hash.update(chunk);
    await output.writeFile(chunk);
  }
  return { bytes, sha256: hash.digest('hex') };
}

function matchesCopiedFile(before: Stats, after: Stats, bytes: number): boolean {
  return bytes === before.size && after.size === bytes && after.mtimeMs === before.mtimeMs
    && after.ctimeMs === before.ctimeMs && after.nlink === 1;
}

function sameFile(before: Stats, initial: Stats): boolean {
  return isSingleLinkFile(before) && before.ino === initial.ino && before.dev === initial.dev && before.size === initial.size;
}

function isSingleLinkFile(stat: Stats): boolean {
  return stat.isFile() && stat.nlink === 1;
}

function changedFile(name: string): VideoRenderSettingsError {
  return new VideoRenderSettingsError([`inputs: file changed while staging: ${name}`]);
}

function assertActive({ deadlineMs, signal }: StagingDeadline): void {
  signal.throwIfAborted();
  if (Date.now() >= deadlineMs) throw new VideoRenderSettingsError(['inputs: staging deadline reached.']);
}
