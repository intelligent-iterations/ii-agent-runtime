import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { CompiledConfiguration } from '../configuration/runtime-configuration.js';
import type { RunJournalRecord } from '../telemetry/run-journal.js';
import { interpretRun, type RunInsight } from './run-events.js';
import { buildSnapshot, type WorkspaceSnapshot } from './workspace-model.js';
import { compileFoundConfiguration, readFoundRun, scanWorkspace, type ConfigurationFile, type FoundConfiguration, type FoundRun,
  type JournalRun, type WorkspaceLocations, type WorkspaceScan, type WorkspaceSource } from './workspace-sources.js';

/** The snapshot of one version of the workspace, with its JSON already serialized for the HTTP response. */
export interface WorkspaceVersion {
  version: string;
  snapshot: WorkspaceSnapshot;
  json: string;
}

export interface WorkspaceIndex {
  /** The current version, after a refresh if the last one is older than `minRefreshMs`. */
  current(): WorkspaceVersion;
  /** One run read in full, for its detail page. */
  readRun(runId: string): { directory: string; record: RunJournalRecord } | undefined;
}

interface IndexedRun {
  stamp: string;
  run: JournalRun;
  insight: RunInsight;
}

/**
 * Keeps the workspace in memory between requests. A refresh walks the locations and stats each run's two files;
 * a run is read and interpreted again only when that stamp changes, and the snapshot is rebuilt only when the
 * version (a digest of every stamp and the local date) changes. Unchanged, a refresh reads no file contents.
 */
export function createWorkspaceIndex(locations: WorkspaceLocations,
  { minRefreshMs = 1_000, now = () => new Date() }: { minRefreshMs?: number; now?: () => Date } = {}): WorkspaceIndex {
  const runs = new RunCache();
  const configurations = new ConfigurationCache();
  let current: WorkspaceVersion | undefined;
  let refreshedAt = -Infinity;

  function refresh(): WorkspaceVersion {
    const time = now();
    if (current && time.getTime() - refreshedAt < minRefreshMs) return current;
    refreshedAt = time.getTime();
    const scan = scanWorkspace(locations);
    const unreadable = runs.update(scan.runs);
    const { files, sources: configurationSources } = configurations.update(scan.configurations);
    const sources = [...scan.sources.map(source => withUnreadable(source, unreadable.get(source.location))), ...configurationSources];
    const version = workspaceVersion(scan, sources, time);
    if (current?.version !== version) {
      const snapshot = buildSnapshot({ sources, runs: runs.all(), configurations: files }, run => runs.insight(run), time);
      current = { version, snapshot, json: JSON.stringify(snapshot) };
    }
    return current;
  }

  return {
    current: refresh,
    readRun(runId) {
      refresh();
      const run = runs.all().find(candidate => candidate.summary.runId === runId);
      const record = run && readFoundRun({ directory: run.directory, runId });
      return run && record ? { directory: run.directory, record } : undefined;
    },
  };
}

/** Every readable run, read again only when its stamp changes. */
class RunCache {
  private readonly indexed = new Map<string, IndexedRun>();
  /** Runs the SDK refused to read, by stamp, so an unchanged unreadable run is not read again on every refresh. */
  private readonly refused = new Map<string, string>();

  /** Matches the cache to the runs found on disk. Returns how many runs in each directory could not be read. */
  update(found: readonly FoundRun[]): Map<string, number> {
    const unreadable = new Map<string, number>();
    for (const run of found) if (!this.read(run)) unreadable.set(run.directory, (unreadable.get(run.directory) ?? 0) + 1);
    const present = new Set(found.map(runPath));
    forgetMissing(this.indexed, present);
    forgetMissing(this.refused, present);
    return unreadable;
  }

  all(): JournalRun[] {
    return [...this.indexed.values()].map(entry => entry.run);
  }

  insight({ directory, summary }: JournalRun): RunInsight {
    return this.indexed.get(runPath({ directory, runId: summary.runId }))!.insight;
  }

  /** Reads the run if it is new or changed. False when the SDK refuses to read it. */
  private read(found: FoundRun): boolean {
    const path = runPath(found);
    if (this.indexed.get(path)?.stamp === found.stamp) return true;
    const run = this.refused.get(path) === found.stamp ? undefined : indexRun(found);
    if (run) {
      this.indexed.set(path, run);
      this.refused.delete(path);
    } else {
      this.indexed.delete(path);
      this.refused.set(path, found.stamp);
    }
    return !!run;
  }
}

/** Every configuration file found, compiled again only when its stamp changes. */
class ConfigurationCache {
  private readonly compiled = new Map<string, { stamp: string; result: CompiledConfiguration | { error: string } }>();

  /** Matches the cache to the files found on disk. Returns the runtime configurations among them, and what to report on each file. */
  update(found: readonly FoundConfiguration[]): { files: ConfigurationFile[]; sources: WorkspaceSource[] } {
    const files: ConfigurationFile[] = [];
    const sources: WorkspaceSource[] = [];
    for (const file of found) {
      const compiled = this.compile(file);
      if (!('error' in compiled)) {
        files.push({ path: file.path, compiled });
        sources.push({ kind: 'configuration', location: file.path, status: 'ok' });
      } else if (file.named) {
        // A folder may hold other JSON; only a file named on its own reports why it is not a runtime configuration.
        sources.push({ kind: 'configuration', location: file.path, status: 'unreadable', detail: compiled.error });
      }
    }
    forgetMissing(this.compiled, new Set(found.map(file => file.path)));
    return { files, sources };
  }

  private compile({ path, stamp }: FoundConfiguration): CompiledConfiguration | { error: string } {
    const cached = this.compiled.get(path);
    if (cached?.stamp === stamp) return cached.result;
    const result = compileFoundConfiguration(path);
    this.compiled.set(path, { stamp, result });
    return result;
  }
}

function forgetMissing(cache: Map<string, unknown>, present: ReadonlySet<string>): void {
  for (const path of cache.keys()) if (!present.has(path)) cache.delete(path);
}

function runPath({ directory, runId }: Pick<FoundRun, 'directory' | 'runId'>): string {
  return join(directory, runId);
}

/** Undefined when the run cannot be read or makes no sense, so one damaged journal is counted on its folder and never hides the others. */
function indexRun(found: FoundRun): IndexedRun | undefined {
  const record = readFoundRun(found);
  try {
    return record && { stamp: found.stamp, run: { directory: found.directory, summary: record.run }, insight: interpretRun(record) };
  } catch { return undefined; }
}

/** A run whose files the SDK refuses to read (for example, readable by other users) is counted on its folder, not shown. */
function withUnreadable(source: WorkspaceSource, count: number | undefined): WorkspaceSource {
  if (!count) return source;
  const readable = Math.max(0, (source.runs ?? 0) - count);
  const detail = `${count} ${count === 1 ? 'run' : 'runs'} could not be read.`;
  return { ...source, runs: readable, status: readable ? 'partial' : 'unreadable', detail: source.detail ? `${source.detail} ${detail}` : detail };
}

/** A digest of everything the snapshot depends on: what was found, when each file last changed, and the local date. */
function workspaceVersion({ runs, configurations }: WorkspaceScan, sources: readonly WorkspaceSource[], time: Date): string {
  const hash = createHash('sha256');
  for (const part of [localDate(time), JSON.stringify(sources),
    ...runs.map(run => `${runPath(run)}@${run.stamp}`), ...configurations.map(file => `${file.path}@${file.stamp}`)]) hash.update(part).update('\n');
  return hash.digest('hex').slice(0, 32);
}

/** Daily counts are calendar days where the console runs, so a new day is a new version even with no new runs. */
function localDate(time: Date): string {
  return `${time.getFullYear()}-${time.getMonth() + 1}-${time.getDate()}`;
}
