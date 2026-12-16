import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { appendTelemetryRecord } from './jsonl-telemetry-file.js';
import { exportRunOtlp } from './otlp-http-exporter.js';
import { collectUsage, duringRun, noteEnded, noteRecorded, type GatewayUsageSource } from './current-run.js';
import { beginRunJournal, projectRunHistory, readRunHistory, turnsHistoryOff, type RunJournal, type RunJournalMetadata } from './run-journal.js';
import type { RunOtlpContext } from './run-otlp.js';

export interface RunTelemetry {
  /** A JSONL file that receives one summary line per run. */
  readonly destination?: { readonly kind: 'jsonl-file'; readonly path: string };
  /**
   * The run history directory that receives each run's journal: its events, status and usage. The console reads it.
   * Left out, it is the project's own history (see `localRunHistory`). `false` keeps no journal.
   */
  readonly history?: { readonly directory: string } | false;
  /** An OpenTelemetry collector that receives each finished run's journal as OTLP traces, metrics and logs. */
  readonly otlp?: RunOtlpDestination;
}

/**
 * Where a finished run's journal is sent over OTLP/HTTP JSON: the collector settings, as the standard
 * `OTEL_EXPORTER_OTLP_*` variables, and the harness and model provider names the projection uses. Pass the
 * settings here rather than leaving them in the process environment, so a collector credential need not reach
 * any process the run starts. Export is bounded and fail-open: the run's result and its local journal stand.
 */
export interface RunOtlpDestination extends RunOtlpContext {
  readonly env: Readonly<Record<string, string | undefined>>;
}

export function telemetryToFile(path?: string): RunTelemetry {
  return path === undefined || path === '' ? {} : { destination: { kind: 'jsonl-file', path } };
}

const EXPORT_NEEDS_HISTORY = 'OpenTelemetry export sends the run journal, so it needs a run history';

/**
 * Selects where each run is recorded. Every run gets a journal in the project's run history unless `history` names
 * another directory or is `false`. OTLP export sends that journal, so asking for it with no history fails rather than
 * exporting nothing.
 */
export function runTelemetry({ file, history, otlp }: {
  file?: string | undefined; history?: string | false | undefined; otlp?: RunOtlpDestination | undefined;
}): RunTelemetry {
  if (otlp && !(history ?? projectRunHistory())) throw Error(EXPORT_NEEDS_HISTORY);
  return { ...telemetryToFile(file), ...(history ? { history: { directory: history } } : history === false ? { history } : {}), ...(otlp ? { otlp } : {}) };
}

const runStatuses = ['succeeded', 'failed', 'denied', 'cancelled'] as const;
export type RunStatus = typeof runStatuses[number];
type Snapshot = () => unknown;
type ModelUsage = Partial<Record<
  'generationRequests' | 'reportedRequests' | 'inputTokens' | 'cachedInputTokens' | 'outputTokens' | 'reasoningTokens' | 'reservedMicrousd',
  number
>> & { usageComplete?: boolean };
type GatewayUsage = Partial<Record<'requests' | 'transferredBytes', number>>;

export interface RunTelemetryRecord {
  schemaVersion: 1;
  runtime: string;
  runId: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  status: RunStatus;
  modelUsage?: ModelUsage[];
  gatewayUsage?: GatewayUsage[];
}

export interface RunTelemetryObservation {
  setStatus(status: RunStatus): void;
  observeModel(snapshot: Snapshot): void;
  observeGateway(snapshot: Snapshot): void;
  /**
   * Adds an application event to the run's journal. Preflight, admission, deployment steps, gateway calls and model
   * requests inside the run record themselves.
   */
  record(source: string, type: string, data?: Record<string, unknown>): void;
}

/**
 * What the run journal says about the run besides its events. The configuration is kept only as a digest; one with
 * `history: false` keeps no journal, whatever the telemetry selects.
 */
export interface RunTelemetryContext extends Partial<Omit<RunJournalMetadata, 'runtime'>> {
  runtime: string;
  signal?: AbortSignal;
  configuration?: unknown;
}

function counters<Key extends string>(rawCounters: unknown, keys: readonly Key[]): Partial<Record<Key, number>> {
  const validatedCounters: Partial<Record<Key, number>> = {};
  if (typeof rawCounters !== 'object' || rawCounters === null) return validatedCounters;
  for (const key of keys) {
    const value = (rawCounters as Record<string, unknown>)[key];
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) validatedCounters[key] = value;
  }
  return validatedCounters;
}

function modelUsage(snapshot: Snapshot): ModelUsage {
  const value = snapshot() as { usage?: unknown; usageComplete?: unknown } | undefined;
  return {
    ...counters(value, ['generationRequests', 'reportedRequests', 'reservedMicrousd']),
    ...counters(value?.usage, ['inputTokens', 'cachedInputTokens', 'outputTokens', 'reasoningTokens']),
    ...(typeof value?.usageComplete === 'boolean' ? { usageComplete: value.usageComplete } : {}),
  };
}

const inactive: RunTelemetryObservation = Object.freeze({
  setStatus() {},
  observeModel() {},
  observeGateway() {},
  record() {},
});

interface RunObservationState {
  status: RunStatus;
  completed: boolean;
  models: Snapshot[];
  gateways: Snapshot[];
  /** What gateways opened in the run report by themselves. Used for a kind the application does not observe itself. */
  joined: GatewayUsageSource[];
}

/**
 * Runs the operation as one recorded run. Everything of the SDK used inside it (preflight, admission, an execution
 * target, the worker gateway, the model session) records into the run's journal without being passed anything. The run
 * ends when the operation settles, including its cleanup, with its model and gateway usage and its status.
 */
export async function withRunTelemetry<Result>(
  telemetry: RunTelemetry,
  context: RunTelemetryContext,
  operation: (observation: RunTelemetryObservation) => Result | Promise<Result>,
): Promise<Result> {
  const { destination } = telemetry;
  const history = selectedHistory(telemetry, context.configuration);
  // Turned off is a choice: nothing inside the run opens one of its own.
  if (!destination && !history) return duringRun(false, () => operation(inactive));
  const path = destination && destinationPath(destination);
  const runtime = runtimeName(context.runtime);
  const journal = history && beginRunJournal({ directory: historyDirectory(history), metadata: journalMetadata(runtime, context),
    configuration: context.configuration ?? { runtime } });
  const startedAt = new Date().toISOString();
  const started = performance.now();
  // With a journal, the summary line carries the journal's run ID so the two records of one run can be matched.
  const identity = { runtime, runId: journal?.runId ?? randomUUID(), startedAt, started };
  const observationState: RunObservationState = { status: 'succeeded', completed: false, models: [], gateways: [], joined: [] };
  const run = observation(observationState, journal);
  collectUsage(run, source => observationState.joined.push(source));
  try {
    const value = await duringRun(run, () => operation(run));
    observationState.completed = true;
    return value;
  } finally {
    noteEnded(run);
    const record = () => runRecord(identity, observationState, context.signal);
    if (path) writeRunRecord(path, record);
    if (journal) {
      finishJournal(journal, record);
      if (telemetry.otlp && history) await exportJournal(journal.runId, historyDirectory(history), telemetry.otlp);
    }
  }
}

/** Sends the finished journal to the collector. Each signal is time-bounded and a failure only warns. */
async function exportJournal(runId: string, directory: string, { env, harnessName, modelProvider }: RunOtlpDestination) {
  try {
    await exportRunOtlp(readRunHistory(runId, directory), { harnessName, modelProvider }, { env: { ...env } });
  } catch {
    process.emitWarning('Could not read the run journal for OpenTelemetry export.', { code: 'RUN_OTLP_EXPORT_FAILED' });
  }
}

function selectedHistory({ history, otlp }: RunTelemetry, configuration: unknown): { readonly directory: string } | undefined {
  if (turnsHistoryOff(configuration)) {
    if (otlp) throw Error(EXPORT_NEEDS_HISTORY);
    return undefined;
  }
  if (history !== undefined) return history || undefined;
  const directory = projectRunHistory();
  return directory ? { directory } : undefined;
}

function historyDirectory(history: { readonly directory: string }): string {
  if (typeof history.directory !== 'string' || !history.directory.trim() || history.directory.includes('\0'))
    throw Error('Run history requires a directory path');
  return resolve(history.directory);
}

function journalMetadata(runtime: string, { harness, worker, limits }: RunTelemetryContext): RunJournalMetadata {
  return { runtime, ...(harness ? { harness } : {}), ...(worker ? { worker } : {}), ...(limits ? { limits } : {}) };
}

/** Usage goes in as one event each for all models and all gateways, the same totals the JSONL record keeps. */
function finishJournal(journal: RunJournal, record: () => RunTelemetryRecord): void {
  try {
    const { status, modelUsage, gatewayUsage } = record();
    recordUsageTotals(journal, modelUsage, gatewayUsage);
    journal.finish(status);
  } catch {
    process.emitWarning('Could not write run telemetry', { code: 'RUN_TELEMETRY_WRITE_FAILED' });
  }
}

function recordUsageTotals(journal: RunJournal, models: readonly ModelUsage[] | undefined, gateways: readonly GatewayUsage[] | undefined): void {
  if (models?.length) journal.record('gateway', 'model.usage', modelUsageEvent(models));
  if (gateways?.length) journal.record('gateway', 'gateway.usage', sum(gateways, ['requests', 'transferredBytes']));
}

/** Records the totals of the gateways that joined a run. A snapshot that fails leaves the totals out, never the run. */
export function recordUsage(journal: RunJournal, sources: readonly GatewayUsageSource[]): void {
  try {
    recordUsageTotals(journal, modelSnapshots(sources).map(modelUsage), sources.map(source => gatewayUsage(source.gateway)));
  } catch {
    process.emitWarning('Could not write run telemetry', { code: 'RUN_TELEMETRY_WRITE_FAILED' });
  }
}

/** One snapshot for each model session: it reports its own total, however many gateways serve it. */
function modelSnapshots(sources: readonly GatewayUsageSource[]): Snapshot[] {
  return [...new Map(sources.flatMap(({ model }) => model ? [[model.session, model.snapshot] as const] : [])).values()];
}

function gatewayUsage(snapshot: Snapshot): GatewayUsage {
  return counters(snapshot(), ['requests', 'transferredBytes']);
}

function modelUsageEvent(models: readonly ModelUsage[]): Record<string, unknown> {
  const { inputTokens, cachedInputTokens, outputTokens, reasoningTokens, ...requests } =
    sum(models, ['generationRequests', 'reportedRequests', 'reservedMicrousd', 'inputTokens', 'cachedInputTokens', 'outputTokens', 'reasoningTokens']);
  const complete = models.map(model => model.usageComplete);
  return { ...requests, usage: { inputTokens, cachedInputTokens, outputTokens, reasoningTokens },
    ...(complete.every(value => typeof value === 'boolean') ? { usageComplete: complete.every(Boolean) } : {}) };
}

function sum<Key extends string>(rows: readonly Partial<Record<Key, unknown>>[], keys: readonly Key[]): Record<Key, number> {
  return Object.fromEntries(keys.map(key => [key, rows.reduce((total, row) => total + (typeof row[key] === 'number' ? row[key] as number : 0), 0)])) as Record<Key, number>;
}

function destinationPath(destination: NonNullable<RunTelemetry['destination']>): string {
  if (destination.kind !== 'jsonl-file' || typeof destination.path !== 'string'
      || !destination.path.trim() || destination.path.includes('\0'))
    throw Error('Telemetry requires a JSONL file path');
  return resolve(destination.path);
}

function runtimeName(runtime: string): string {
  if (typeof runtime !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(runtime))
    throw Error('Invalid telemetry runtime name');
  return runtime;
}

function observation(observationState: RunObservationState, journal: RunJournal | undefined): RunTelemetryObservation {
  const run: RunTelemetryObservation = {
    setStatus(result) {
      if (!runStatuses.includes(result)) throw Error('Invalid telemetry run status');
      observationState.status = result;
    },
    observeModel(snapshot) { observationState.models.push(snapshot); },
    observeGateway(snapshot) { observationState.gateways.push(snapshot); },
    record(source, type, data) {
      noteRecorded(run, type);
      journal?.record(source, type, data);
    },
  };
  return run;
}

function runRecord({ runtime, runId, startedAt, started }: {
  runtime: string; runId: string; startedAt: string; started: number;
}, { status, completed, joined, ...observed }: RunObservationState, signal: AbortSignal | undefined): RunTelemetryRecord {
  const models = observed.models.length ? observed.models : modelSnapshots(joined);
  const gateways = observed.gateways.length ? observed.gateways : joined.map(source => source.gateway);
  return {
    schemaVersion: 1, runtime, runId, startedAt, finishedAt: new Date().toISOString(),
    durationMs: Math.round(performance.now() - started),
    status: completed ? status : signal?.aborted ? 'cancelled' : 'failed',
    ...(models.length ? { modelUsage: models.map(modelUsage) } : {}),
    ...(gateways.length ? { gatewayUsage: gateways.map(gatewayUsage) } : {}),
  };
}

function writeRunRecord(path: string, record: () => RunTelemetryRecord): void {
  try {
    appendTelemetryRecord(path, record());
  } catch {
    // An observation or write failure preserves the run outcome and its original errors.
    process.emitWarning('Could not write run telemetry', { code: 'RUN_TELEMETRY_WRITE_FAILED' });
  }
}
