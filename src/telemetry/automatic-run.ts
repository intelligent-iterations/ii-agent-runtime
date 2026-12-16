import { basename } from 'node:path';
import { collectUsage, type GatewayUsageSource } from './current-run.js';
import type { RunContextRecorder } from './run-context.js';
import { beginRunJournal, projectRunHistory, type RunJournalMetadata } from './run-journal.js';
import { recordUsage, type RunStatus } from './run-telemetry.js';

/** What a run the SDK opens is called and which settings it ran with. The configuration is kept only as a digest. */
export interface RunDescription { metadata: Omit<RunJournalMetadata, 'runtime'> & { runtime?: string | undefined }; configuration: unknown }

export interface AutomaticRun {
  readonly recorder: RunContextRecorder;
  /** `ended` when the work is over and only the application knows how it went. */
  finish(status: RunStatus | 'ended'): void;
}

/**
 * Opens a run for work that no one placed in a run, so that it is on the record without any setup. It goes in the
 * project's run history. Undefined when history is turned off or cannot be written, which never affects the work.
 */
export function openAutomaticRun({ metadata, configuration }: RunDescription): AutomaticRun | undefined {
  const directory = projectRunHistory();
  const journal = directory && beginRunJournal({ directory, metadata: { ...metadata, runtime: runtimeLabel(metadata.runtime) }, configuration });
  if (!journal) return undefined;
  const sources: GatewayUsageSource[] = [];
  collectUsage(journal, source => sources.push(source));
  const run: AutomaticRun = {
    recorder: journal,
    finish(status) {
      openRuns.delete(run);
      recordUsage(journal, sources);
      journal.finish(status);
    },
  };
  if (!endsAtExit) process.once('exit', finishOpenRuns);
  endsAtExit = true;
  openRuns.add(run);
  return run;
}

const openRuns = new Set<AutomaticRun>();
let endsAtExit = false;

/**
 * A process that exits without closing its target or gateway still ends their runs. One stopped by a signal it does not
 * handle, such as Ctrl-C, gets no exit event: its run stays `started`.
 */
function finishOpenRuns(exitCode: number): void {
  for (const run of openRuns) run.finish(exitCode ? 'failed' : 'ended');
}

/** A usable runtime name: the one given, otherwise the project folder's. */
function runtimeLabel(name: string | undefined): string {
  if (name && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(name)) return name;
  return basename(process.cwd()).replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^[^a-zA-Z0-9]+/, '').slice(0, 64) || 'agent-runtime';
}

const waitingGateways = new Map<string, (recorder: RunContextRecorder) => void>();

/** A gateway opened outside any run waits under its endpoint for the worker that connects to it. */
export function awaitWorker(endpoint: string, join: (recorder: RunContextRecorder) => void): void {
  waitingGateways.set(endpoint, join);
}

export function stopAwaitingWorker(endpoint: string): void {
  waitingGateways.delete(endpoint);
}

/** The worker of `recorder`'s run connects to the gateway at `endpoint`, which puts the gateway in the same run. */
export function connectGateway(endpoint: string, recorder: RunContextRecorder): void {
  waitingGateways.get(endpoint)?.(recorder);
}
