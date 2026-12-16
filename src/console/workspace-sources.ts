import { lstatSync, readdirSync, type Dirent } from 'node:fs';
import { homedir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { compileConfigurationFile } from '../configuration/configuration-file.js';
import type { CompiledConfiguration } from '../configuration/runtime-configuration.js';
import { readRunHistory, type RunJournalRecord, type RunJournalSummary } from '../telemetry/run-journal.js';
import { checkedRecord } from './journal-shapes.js';

/** Where the console looks. Every location is supplied by the caller or is the SDK's documented journal default. */
export interface WorkspaceLocations {
  historyDirectories: readonly string[];
  configurationPaths: readonly string[];
}

export interface WorkspaceSource {
  kind: 'run-history' | 'configuration';
  location: string;
  status: 'ok' | 'empty' | 'partial' | 'unreadable';
  detail?: string;
  runs?: number;
}

export interface JournalRun {
  directory: string;
  summary: RunJournalSummary;
}

export interface ConfigurationFile {
  path: string;
  compiled: CompiledConfiguration;
}

export interface WorkspaceInventory {
  sources: WorkspaceSource[];
  runs: JournalRun[];
  configurations: ConfigurationFile[];
}

/** A run folder found on disk, with a stamp of its two files that changes whenever either is written. */
export interface FoundRun {
  directory: string;
  runId: string;
  stamp: string;
}

/** A configuration file found on disk. `named` is true when the caller passed the file itself rather than its folder. */
export interface FoundConfiguration {
  path: string;
  stamp: string;
  named: boolean;
}

/** What one walk of the locations found, without reading any journal or configuration. */
export interface WorkspaceScan {
  /** One entry per journal folder, plus one for each location with no runs or a walk that stopped early. */
  sources: WorkspaceSource[];
  runs: FoundRun[];
  configurations: FoundConfiguration[];
}

/** A run folder is named by its run ID, as the SDK writes it: creation time in milliseconds, then a UUID. */
const runIdPattern = /^\d{13}-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const configurationExtensions = new Set(['.json', '.yaml', '.yml']);
const MAX_RUNS_PER_DIRECTORY = 2_000;
const MAX_CONFIGURATION_FILES = 128;
/** The walk below each history location is bounded, so a location set too high costs at most this much per refresh. */
const MAX_DEPTH = 6;
const MAX_FOLDERS = 2_000;

/** The SDK writes journals under this directory by default, one child directory per project. */
export function defaultHistoryDirectories(environment: NodeJS.ProcessEnv = process.env): string[] {
  const configured = environment.II_RUNTIME_HISTORY_DIR;
  return [...new Set([...(configured ? [resolve(configured)] : []), join(homedir(), '.local', 'state', 'ii-agent-runtime')])];
}

/**
 * Finds every run and configuration file under the locations, reading only folder listings and file metadata.
 * Each history location is walked recursively; a folder that holds run folders is a journal folder.
 */
export function scanWorkspace(locations: WorkspaceLocations): WorkspaceScan {
  const sources: WorkspaceSource[] = [];
  const journals = new Map<string, string[]>();
  for (const location of new Set(locations.historyDirectories.map(path => resolve(path)))) {
    const walk = journalFolders(location);
    for (const [directory, ids] of walk.found) if (!journals.has(directory)) journals.set(directory, ids);
    if (walk.missing) sources.push({ kind: 'run-history', location, status: 'empty', detail: 'No run history at this location yet.' });
    else if (!walk.found.size) sources.push({ kind: 'run-history', location, status: 'empty', detail: 'No run folders were found here.' });
    if (walk.truncated) sources.push({ kind: 'run-history', location, status: 'partial',
      detail: `Stopped after ${MAX_FOLDERS.toLocaleString('en')} folders or ${MAX_DEPTH} levels. Point --history closer to the runs.` });
  }
  const runs: FoundRun[] = [];
  for (const [directory, ids] of [...journals].sort(([left], [right]) => left.localeCompare(right))) {
    const found = [...ids].sort().reverse().slice(0, MAX_RUNS_PER_DIRECTORY).flatMap(runId => {
      const stamp = runStamp(join(directory, runId));
      return stamp ? [{ directory, runId, stamp }] : [];
    });
    runs.push(...found);
    sources.push({ kind: 'run-history', location: directory, status: found.length ? 'ok' : 'empty', runs: found.length,
      ...(ids.length > MAX_RUNS_PER_DIRECTORY ? { detail: `Showing the newest ${MAX_RUNS_PER_DIRECTORY.toLocaleString('en')} of ${ids.length.toLocaleString('en')} runs.` } : {}) });
  }
  return { sources, runs, configurations: configurationFiles(locations.configurationPaths) };
}

/** Reads one found run, its summary and its events, through the SDK. Undefined when the run cannot be read safely or shown. */
export function readFoundRun(run: Pick<FoundRun, 'directory' | 'runId'>): RunJournalRecord | undefined {
  try {
    const record = readRunHistory(run.runId, run.directory);
    return record && checkedRecord(record);
  } catch { return undefined; }
}

/** Compiles one configuration file with the SDK compiler. */
export function compileFoundConfiguration(path: string): CompiledConfiguration | { error: string } {
  try { return compileConfigurationFile(path); } catch (error) { return { error: (error as Error).message }; }
}

/**
 * Walks one location depth-first. Symbolic links are never followed, and hidden folders and node_modules are skipped.
 * Run folders are not entered: their contents are the SDK's to read.
 */
function journalFolders(location: string): { found: Map<string, string[]>; missing: boolean; truncated: boolean } {
  const found = new Map<string, string[]>();
  if (!isDirectory(location)) return { found, missing: true, truncated: false };
  const pending = [{ path: location, depth: 0 }];
  let visited = 0;
  let truncated = false;
  while (pending.length) {
    const { path, depth } = pending.pop()!;
    if (++visited > MAX_FOLDERS) { truncated = true; break; }
    const entries = folders(path);
    const runIds = entries.filter(name => runIdPattern.test(name));
    if (runIds.length) found.set(path, runIds);
    const children = entries.filter(name => !runIdPattern.test(name) && !name.startsWith('.') && name !== 'node_modules');
    if (children.length && depth >= MAX_DEPTH) truncated = true;
    else for (const name of children.reverse()) pending.push({ path: join(path, name), depth: depth + 1 });
  }
  return { found, missing: false, truncated };
}

/** The real folders directly inside a folder, sorted; symbolic links are left out. */
function folders(path: string): string[] {
  let entries: Dirent[];
  try { entries = readdirSync(path, { withFileTypes: true }); } catch { return []; }
  return entries.filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
}

/**
 * Changes when the summary is replaced (finishing renames a new file over it), when the event log grows, or when either
 * file's permissions change, which decides whether the SDK will read it. Undefined until run.json exists.
 */
function runStamp(runDirectory: string): string | undefined {
  const summary = fileStamp(join(runDirectory, 'run.json'));
  return summary && `${summary}|${fileStamp(join(runDirectory, 'events.jsonl')) ?? '-'}`;
}

function fileStamp(path: string): string | undefined {
  try {
    const info = lstatSync(path);
    return `${info.ino}:${info.mode}:${info.size}:${info.mtimeMs}`;
  } catch { return undefined; }
}

function configurationFiles(paths: readonly string[]): FoundConfiguration[] {
  const found: FoundConfiguration[] = [];
  for (const location of new Set(paths.map(path => resolve(path)))) {
    const named = !isDirectory(location);
    const files = named ? [location] : listFiles(location).filter(name => configurationExtensions.has(extname(name))).map(name => join(location, name));
    for (const path of files.slice(0, MAX_CONFIGURATION_FILES - found.length)) found.push({ path, stamp: fileStamp(path) ?? '-', named });
  }
  return found;
}

function listFiles(path: string): string[] {
  try { return readdirSync(path, { withFileTypes: true }).filter(entry => entry.isFile()).map(entry => entry.name).sort(); } catch { return []; }
}

function isDirectory(path: string): boolean {
  try { return lstatSync(path).isDirectory(); } catch { return false; }
}
