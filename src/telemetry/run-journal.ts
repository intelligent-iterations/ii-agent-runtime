import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { appendTelemetryLine } from './jsonl-telemetry-file.js';
import { noteEnded, noteRecorded } from './current-run.js';
import type { RunStatus } from './run-telemetry.js';

const runIdPattern = /^\d{13}-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const eventLabelPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;
const maxEventBytes = 2 * 1024 * 1024;

export interface RunJournalMetadata {
  runtime: string;
  /** The agent harness and its model. `name` identifies the adapter, such as `codex`. Absent for a run without an agent. */
  harness?: { name?: string; version: string; model: string };
  /** The isolated worker's image and limits. Absent for a run that starts no worker, such as a preflight check. */
  worker?: { image: string; cpu: number; memoryMiB: number; timeoutSeconds: number };
  /** The most model use the gateway allows this run, so a reader can show usage against it. Absent for a run without a budget. */
  limits?: { maxModelRequests?: number; maxModelCostMicrousdPerRun?: number };
}

export interface RunJournalSummary extends RunJournalMetadata {
  schemaVersion: 1;
  runId: string;
  status: 'started' | 'ended' | RunStatus;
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
  finish(status: RunStatus | 'ended'): void;
}

export function createRunId(): string {
  return `${Date.now()}-${randomUUID()}`;
}

/**
 * Where a project keeps its run history by default, which is where the console looks: one directory per project under
 * `~/.local/state/ii-agent-runtime`. `II_RUNTIME_HISTORY_DIR` chooses another directory; `II_RUNTIME_HISTORY_DISABLED=1` keeps none.
 */
export function localRunHistory(projectDirectory: string, environment: NodeJS.ProcessEnv = process.env): string | undefined {
  if (['1', 'true'].includes(environment.II_RUNTIME_HISTORY_DISABLED ?? '')) return undefined;
  if (environment.II_RUNTIME_HISTORY_DIR) return resolve(environment.II_RUNTIME_HISTORY_DIR);
  const project = createHash('sha256').update(realpathSync(projectDirectory)).digest('hex').slice(0, 20);
  return join(homedir(), '.local', 'state', 'ii-agent-runtime', project);
}

/** Whether a runtime's configuration turns its run history off, as `history: false` does. */
export function turnsHistoryOff(configuration: unknown): boolean {
  return (configuration as { history?: unknown } | null | undefined)?.history === false;
}

/** The run history of the project this process runs in, used when no other is named. Undefined when history is turned off. */
export function projectRunHistory(): string | undefined {
  try { return localRunHistory(process.cwd()); } catch { return undefined; }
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

/**
 * Continue an open local journal after handing off its writer. The owner must
 * serialize writers for the same run, including the handoff. A terminal
 * journal cannot be reopened. Use "ended" when an end was observed without
 * an execution result.
 */
export function resumeRunJournal(directory: string, runId: string): RunJournal | undefined {
  if (!runIdPattern.test(runId)) return undefined;
  try {
    assertPrivateDirectory(directory);
    const runDirectory = join(directory, runId);
    const summary = readSummary(runDirectory, runId);
    if (summary.status !== 'started') return undefined;
    const elapsed = Date.now() - Date.parse(summary.startedAt);
    if (!Number.isFinite(elapsed)) throw Error('Invalid journal start time');
    let bytes = 0;
    try {
      const info = lstatSync(join(runDirectory, 'events.jsonl'));
      if (!info.isFile() || (info.mode & 0o077)) throw Error('Invalid journal event file');
      bytes = info.size;
    } catch (error) {
      if (!missing(error)) throw error;
    }
    return createWriter(runDirectory, summary, performance.now() - Math.max(0, elapsed), bytes);
  } catch (error) {
    if (missing(error)) return undefined;
    throw error;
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
  return {
    schemaVersion: 1, runId, runtime: metadata.runtime, status: 'started', startedAt: new Date().toISOString(),
    ...(metadata.harness ? { harness: journalHarness(metadata.harness) } : {}),
    ...(metadata.worker ? { worker: journalWorker(metadata.worker) } : {}),
    ...(metadata.limits ? { limits: journalLimits(metadata.limits) } : {}),
    configurationDigest: `sha256:${createHash('sha256').update(JSON.stringify(configuration)).digest('hex')}`,
  };
}

function journalHarness({ name, version, model }: NonNullable<RunJournalMetadata['harness']>): NonNullable<RunJournalMetadata['harness']> {
  return typeof name === 'string' && eventLabelPattern.test(name) ? { name, version, model } : { version, model };
}

function journalWorker({ image, cpu, memoryMiB, timeoutSeconds }: NonNullable<RunJournalMetadata['worker']>): NonNullable<RunJournalMetadata['worker']> {
  return { image, cpu, memoryMiB, timeoutSeconds };
}

function journalLimits({ maxModelRequests, maxModelCostMicrousdPerRun }: NonNullable<RunJournalMetadata['limits']>): NonNullable<RunJournalMetadata['limits']> {
  const limit = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
  return { ...(limit(maxModelRequests) ? { maxModelRequests } : {}), ...(limit(maxModelCostMicrousdPerRun) ? { maxModelCostMicrousdPerRun } : {}) };
}

function createWriter(runDirectory: string, summary: RunJournalSummary, startedAtMs: number, bytesWritten = 0): RunJournal {
  const eventsPath = join(runDirectory, 'events.jsonl');
  let available = true;
  let finished = false;
  let droppedEvents = 0;

  function unavailable() {
    warnUnavailable();
    available = false;
  }

  const journal: RunJournal = {
    runId: summary.runId,
    record(source, type, data = {}) {
      if (!available || finished) return;
      noteRecorded(journal, type);
      try {
        const line = Buffer.from(JSON.stringify({ timestamp: new Date().toISOString(), source, type, data }) + '\n');
        if (bytesWritten + line.length > maxEventBytes) { droppedEvents++; return; }
        appendTelemetryLine(eventsPath, line, { requirePrivate: true });
        bytesWritten += line.length;
      } catch { unavailable(); }
    },
    finish(status) {
      noteEnded(journal);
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
  return journal;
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
