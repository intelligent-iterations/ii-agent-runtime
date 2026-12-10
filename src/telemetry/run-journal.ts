import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { appendTelemetryLine } from './jsonl-telemetry-file.js';
import type { RunStatus } from './run-telemetry.js';

const runIdPattern = /^\d{13}-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const eventLabelPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;
const maxEventBytes = 2 * 1024 * 1024;

interface RunJournalMetadata {
  runtime: string;
  harness: { version: string; model: string };
  worker: { image: string; cpu: number; memoryMiB: number; timeoutSeconds: number };
}

export interface RunJournalSummary extends RunJournalMetadata {
  schemaVersion: 1;
  runId: string;
  status: 'started' | RunStatus;
  startedAt: string;
  finishedAt?: string;
  durationMs?: number;
  configurationDigest: string;
  droppedEvents?: number;
}

export interface RunJournalEvent {
  timestamp: string;
  source: string;
  type: string;
  data: Record<string, unknown>;
}

export interface RunJournalRecord {
  run: RunJournalSummary;
  events: RunJournalEvent[];
  unreadableEvents?: number;
}

export interface RunJournal {
  runId: string;
  record(source: string, type: string, data?: Record<string, unknown>): void;
  finish(status: RunStatus): void;
}

export function createRunId(): string {
  return `${Date.now()}-${randomUUID()}`;
}

export function ensureRunJournalDirectory(directory: string): void {
  mkdirSync(directory, { mode: 0o700, recursive: true });
  assertPrivateDirectory(directory);
}

/** History is best-effort observability. An unavailable sink never changes the outcome of a run. */
export function beginRunJournal({ directory, metadata, configuration, runId = createRunId() }:
  { directory: string; metadata: RunJournalMetadata; configuration: unknown; runId?: string }): RunJournal | undefined {
  const startedAtMs = performance.now();
  try {
    if (!runIdPattern.test(runId)) throw Error('Invalid local run ID');
    ensureRunJournalDirectory(directory);
    const runDirectory = join(directory, runId);
    const summary = summarizeRun(metadata, configuration, runId);
    mkdirSync(runDirectory, { mode: 0o700 });
    writeFileSync(join(runDirectory, 'run.json'), JSON.stringify(summary), { mode: 0o600, flag: 'wx' });
    return createWriter(runDirectory, summary, startedAtMs);
  } catch {
    warnUnavailable();
    return undefined;
  }
}

/** Read a bounded page of summaries. Event bodies are loaded only for a selected run. */
export function listRunHistory(directory: string, before?: string): { runs: RunJournalSummary[]; next?: string } {
  let entries;
  try {
    assertPrivateDirectory(directory);
    entries = readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if (missing(error)) return { runs: [] };
    throw error;
  }
  const page = entries.filter(entry => entry.isDirectory() && runIdPattern.test(entry.name) && (!before || entry.name < before))
    .map(entry => entry.name).sort().reverse().slice(0, 51);
  const runs = page.slice(0, 50).flatMap(id => {
    try { return [readSummary(join(directory, id), id)]; } catch { return []; }
  });
  const next = page.length > 50 ? page[49] : undefined;
  return { runs, ...(next ? { next } : {}) };
}

export function readRunHistory(id: string, directory: string): RunJournalRecord | undefined {
  if (!runIdPattern.test(id)) return undefined;
  try {
    assertPrivateDirectory(directory);
    const runDirectory = join(directory, id);
    const run = readSummary(runDirectory, id);
    return { run, ...readEvents(join(runDirectory, 'events.jsonl')) };
  } catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
}

function summarizeRun(metadata: RunJournalMetadata, configuration: unknown, runId: string): RunJournalSummary {
  const { version, model } = metadata.harness;
  const { image, cpu, memoryMiB, timeoutSeconds } = metadata.worker;
  return {
    schemaVersion: 1, runId, runtime: metadata.runtime, status: 'started',
    startedAt: new Date().toISOString(), harness: { version, model }, worker: { image, cpu, memoryMiB, timeoutSeconds },
    configurationDigest: `sha256:${createHash('sha256').update(JSON.stringify(configuration)).digest('hex')}`,
  };
}

function createWriter(runDirectory: string, summary: RunJournalSummary, startedAtMs: number): RunJournal {
  const eventsPath = join(runDirectory, 'events.jsonl');
  let available = true;
  let finished = false;
  let bytesWritten = 0;
  let droppedEvents = 0;

  function unavailable() {
    warnUnavailable();
    available = false;
  }

  return {
    runId: summary.runId,
    record(source, type, data = {}) {
      if (!available || finished) return;
      try {
        const line = Buffer.from(JSON.stringify({ timestamp: new Date().toISOString(), source, type, data }) + '\n');
        if (bytesWritten + line.length > maxEventBytes) { droppedEvents++; return; }
        appendTelemetryLine(eventsPath, line, { requirePrivate: true });
        bytesWritten += line.length;
      } catch { unavailable(); }
    },
    finish(status) {
      if (!available || finished) return;
      finished = true;
      try {
        const pending = join(runDirectory, 'completed.json');
        writeFileSync(pending, JSON.stringify({
          ...summary, status, finishedAt: new Date().toISOString(), durationMs: Math.round(performance.now() - startedAtMs), droppedEvents,
        }), { mode: 0o600, flag: 'wx' });
        renameSync(pending, join(runDirectory, 'run.json'));
      } catch { unavailable(); }
    },
  };
}

function readEvents(path: string): Pick<RunJournalRecord, 'events' | 'unreadableEvents'> {
  try {
    const journal = readRegularFile(path, maxEventBytes);
    let unreadableEvents = 0;
    const events = journal.split('\n').filter(Boolean).flatMap(line => {
      try {
        const event = JSON.parse(line);
        if (validEvent(event)) return [event];
      } catch { /* Count malformed lines and retain readable events. */ }
      unreadableEvents++;
      return [];
    });
    return { events, unreadableEvents };
  } catch (error) {
    if (missing(error)) return { events: [] };
    throw error;
  }
}

function validEvent(event: Partial<RunJournalEvent> | null): event is RunJournalEvent {
  return typeof event?.source === 'string' && eventLabelPattern.test(event.source) &&
    typeof event.type === 'string' && eventLabelPattern.test(event.type) &&
    typeof event.timestamp === 'string' && Number.isFinite(Date.parse(event.timestamp)) &&
    !!event.data && typeof event.data === 'object' && !Array.isArray(event.data);
}

function readSummary(directory: string, runId: string): RunJournalSummary {
  assertPrivateDirectory(directory);
  const summary = JSON.parse(readRegularFile(join(directory, 'run.json'), 16_384));
  if (summary?.schemaVersion !== 1 || summary.runId !== runId) throw Error('Invalid run history summary');
  return summary;
}

function readRegularFile(path: string, limit: number): string {
  const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(file);
    if (!info.isFile() || (info.mode & 0o077)) throw Error('The run history file must be private');
    if (info.size > limit) throw Error('Run history file exceeds its size limit');
    const bytes = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(file, bytes, offset, bytes.length - offset, null);
      if (count === 0) break;
      offset += count;
    }
    return bytes.subarray(0, offset).toString('utf8');
  } finally {
    closeSync(file);
  }
}

function assertPrivateDirectory(path: string): void {
  const directory = lstatSync(path);
  if (!directory.isDirectory() || (directory.mode & 0o077)) throw Error('The run history directory must be private');
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

function warnUnavailable(): void {
  process.emitWarning('Could not write local run history.', { code: 'RUN_HISTORY_WRITE_FAILED' });
}
