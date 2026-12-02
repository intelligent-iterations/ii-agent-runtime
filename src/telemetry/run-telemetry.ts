import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { appendTelemetryRecord } from './jsonl-telemetry-file.js';

export interface RunTelemetry {
  readonly destination?: { readonly kind: 'jsonl-file'; readonly path: string };
}

export function telemetryToFile(path?: string): RunTelemetry {
  return path === undefined || path === '' ? {} : { destination: { kind: 'jsonl-file', path } };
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
});

interface RunObservationState {
  status: RunStatus;
  completed: boolean;
  models: Snapshot[];
  gateways: Snapshot[];
}

/** Writes one run record after the operation settles, including cleanup in the operation's duration. */
export async function withRunTelemetry<Result>(
  telemetry: RunTelemetry,
  context: { runtime: string; signal?: AbortSignal },
  operation: (observation: RunTelemetryObservation) => Result | Promise<Result>,
): Promise<Result> {
  const destination = telemetry.destination;
  if (!destination) return operation(inactive);
  const path = destinationPath(destination);
  const runtime = runtimeName(context.runtime);
  const startedAt = new Date().toISOString();
  const started = performance.now();
  const identity = { runtime, runId: randomUUID(), startedAt, started };
  const observationState: RunObservationState = { status: 'succeeded', completed: false, models: [], gateways: [] };
  try {
    const value = await operation(observation(observationState));
    observationState.completed = true;
    return value;
  } finally {
    writeRunRecord(path, () => runRecord(identity, observationState, context.signal));
  }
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

function observation(observationState: RunObservationState): RunTelemetryObservation {
  return {
    setStatus(result) {
      if (!runStatuses.includes(result)) throw Error('Invalid telemetry run status');
      observationState.status = result;
    },
    observeModel(snapshot) { observationState.models.push(snapshot); },
    observeGateway(snapshot) { observationState.gateways.push(snapshot); },
  };
}

function runRecord({ runtime, runId, startedAt, started }: {
  runtime: string; runId: string; startedAt: string; started: number;
}, { status, completed, models, gateways }: RunObservationState, signal: AbortSignal | undefined): RunTelemetryRecord {
  return {
    schemaVersion: 1, runtime, runId, startedAt, finishedAt: new Date().toISOString(),
    durationMs: Math.round(performance.now() - started),
    status: completed ? status : signal?.aborted ? 'cancelled' : 'failed',
    ...(models.length ? { modelUsage: models.map(modelUsage) } : {}),
    ...(gateways.length ? { gatewayUsage: gateways.map(snapshot => counters(snapshot(), ['requests', 'transferredBytes'])) } : {}),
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
