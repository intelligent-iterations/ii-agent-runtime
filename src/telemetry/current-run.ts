import { AsyncLocalStorage } from 'node:async_hooks';
import type { RunContextRecorder } from './run-context.js';

/** Where a component records: a recorder it is given, `false` for nowhere, or left out for the run it works in. */
export type RecordOption = RunContextRecorder | false | undefined;

type Snapshot = () => unknown;
/** Usage a gateway can report for its run without the application asking for it. Gateways that share a model `session` count it once. */
export interface GatewayUsageSource { gateway: Snapshot; model?: { session: object; snapshot: Snapshot } | undefined }

const nowhere: RunContextRecorder = Object.freeze({ record() {} });
const runs = new AsyncLocalStorage<RunContextRecorder>();
const usageCollectors = new WeakMap<RunContextRecorder, (source: GatewayUsageSource) => void>();

/** Makes `recorder` the current run for everything the operation starts. `false` records nothing in it. */
export function duringRun<Result>(recorder: RunContextRecorder | false, operation: () => Result): Result {
  return runs.run(recorder || nowhere, operation);
}

/** The run this work is in. Work that outlives its run is in none. */
export function currentRun(): RunContextRecorder | undefined {
  const run = runs.getStore();
  return run && !hasEnded(run) ? run : undefined;
}

/** The recorder a component was given, or its current run. Undefined only when it has neither. */
export function chosenRecorder(record: RecordOption): RunContextRecorder | undefined {
  return record === false ? nowhere : record ?? currentRun();
}

/** Whether this is where a component told to record nothing records. */
export function recordsNothing(recorder: RunContextRecorder): boolean {
  return recorder === nowhere;
}

const failedRecorders = new WeakSet<RunContextRecorder>();

/**
 * Records one event. An application can supply the recorder, so one that throws or rejects is reported once and otherwise
 * ignored: recording never changes the work being recorded, least of all its cleanup. Every SDK component records through this.
 */
export function recordEvent(recorder: RunContextRecorder, source: string, type: string, data: Record<string, unknown>): void {
  const reportFailure = () => {
    if (failedRecorders.has(recorder)) return;
    failedRecorders.add(recorder);
    process.emitWarning('Could not record a run event.', { code: 'RUN_EVENT_RECORD_FAILED' });
  };
  try {
    const pending: unknown = recorder.record(source, type, data);
    if (pending instanceof Promise) pending.catch(reportFailure);
  } catch { reportFailure(); }
}

const endedRuns = new WeakSet<RunContextRecorder>();

/** Notes that a run is over and keeps no further events, so work that outlives it is recorded elsewhere. */
export function noteEnded(recorder: RunContextRecorder): void {
  endedRuns.add(recorder);
}

export function hasEnded(recorder: RunContextRecorder): boolean {
  return endedRuns.has(recorder);
}

const recordedTypes = new WeakMap<RunContextRecorder, Set<string>>();

/** Notes that a run has an event of this type, so the SDK does not add its own version of one the application records. */
export function noteRecorded(recorder: RunContextRecorder, type: string): void {
  const types = recordedTypes.get(recorder) ?? new Set();
  recordedTypes.set(recorder, types.add(type));
}

export function hasRecorded(recorder: RunContextRecorder, type: string): boolean {
  return recordedTypes.get(recorder)?.has(type) ?? false;
}

/** Lets a run receive usage from the gateways that join it. */
export function collectUsage(recorder: RunContextRecorder, collect: (source: GatewayUsageSource) => void): void {
  usageCollectors.set(recorder, collect);
}

/** Reports a gateway's usage to its run. A recorder that keeps no totals ignores it. */
export function reportUsage(recorder: RunContextRecorder, source: GatewayUsageSource): void {
  usageCollectors.get(recorder)?.(source);
}
