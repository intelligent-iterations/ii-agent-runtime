import { cpSync, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { painter, type Paint } from './terminal-style.js';

/** The command refused to write; nothing was written. */
export class StarterRefusal extends Error {}

/** The agents a starter can run: a scripted stand-in, or the Codex harness. */
export const STARTER_HARNESSES = ['stand-in', 'codex'] as const;
export type StarterHarness = (typeof STARTER_HARNESSES)[number];

/** The folder under templates/ that holds each starter. */
export const STARTER_TEMPLATE_FOLDERS: Readonly<Record<StarterHarness, string>> = { 'stand-in': 'quickstart', codex: 'codex' };

type StarterEntries = ReadonlyArray<readonly [name: string, description: string]>;

const SHARED_ENTRIES = {
  tool: ['read-host-file-tool.mjs', 'the tool the agent may call'],
  hostFiles: ['host-files/', 'two files on the host; the grant covers one'],
  run: ['run.mjs', 'starts the run'],
  linuxHost: ['linux-host/', 'the Linux container macOS needs for Docker workers'],
  support: ['support/', 'gateway and launch code; no need to edit'],
} as const;

const STARTER_ENTRIES: Readonly<Record<StarterHarness, StarterEntries>> = {
  'stand-in': [
    ['runtime.mjs', 'the worker, its limits, the agent, and the grant'],
    SHARED_ENTRIES.tool,
    ['agent.mjs', 'a scripted stand-in for your agent'],
    SHARED_ENTRIES.hostFiles, SHARED_ENTRIES.run, SHARED_ENTRIES.linuxHost, SHARED_ENTRIES.support,
  ],
  codex: [
    ['runtime.mjs', 'the worker, Codex, the task, grant, and budget'],
    ['telemetry.mjs', 'shows recorded runs and exports OpenTelemetry data'],
    SHARED_ENTRIES.tool,
    ['worker/', 'what runs in the worker: Codex and the tool bridge'],
    SHARED_ENTRIES.hostFiles, SHARED_ENTRIES.run, SHARED_ENTRIES.linuxHost, SHARED_ENTRIES.support,
  ],
};

export interface StarterRequest {
  /** Folder holding the starter files that ship in the package. */
  templateDirectory: string;
  /** Where to write the starter, as the caller typed it. */
  directory: string;
}

/** Copies the starter into `directory`, which must be missing or empty. Writes nothing otherwise. */
export function createStarter({ templateDirectory, directory }: StarterRequest): void {
  const refusal = refusalFor(directory);
  if (refusal) throw new StarterRefusal(refusal);
  mkdirSync(directory, { recursive: true });
  cpSync(templateDirectory, directory, { recursive: true, errorOnExist: true, force: false });
}

function refusalFor(directory: string): string | undefined {
  const label = withoutTrailingSlash(directory);
  const advice = `Nothing was written. Choose another directory: ii-agent-runtime init <directory>`;
  if (!existsSync(directory)) return undefined;
  if (!statSync(directory).isDirectory()) return `${label} already exists and is not a directory. ${advice}`;
  if (readdirSync(directory).length > 0) return `${label}/ already exists and is not empty. ${advice}`;
  return undefined;
}

/** What `init` prints after it wrote the starter. With `paint`, names are bold, descriptions and labels dim and the command to copy cyan; the words are the same. */
export function starterSummary(directory: string, harness: StarterHarness = 'stand-in', paint: Paint = painter(false)): string {
  const label = withoutTrailingSlash(directory);
  const entries = STARTER_ENTRIES[harness];
  const width = Math.max(...entries.map(([name]) => name.length)) + 3;
  const listing = [`Created ${paint.bold(`${label}/`)}`, '',
    ...entries.map(([name, description]) => `  ${paint.bold(name)}${' '.repeat(width - name.length)}${paint.dim(description)}`), ''];
  const run = `node ${label}/run.mjs`;
  if (harness === 'stand-in') return [...listing, `${paint.dim('Run it:')}  ${paint.cyan(run)}`].join('\n');
  return [...listing, `${paint.dim('Set your key:')}  ${paint.cyan('read -rs OPENAI_API_KEY && export OPENAI_API_KEY')}`, `${paint.dim('Run it:')}        ${paint.cyan(run)}`].join('\n');
}

function withoutTrailingSlash(directory: string): string {
  return directory.length > 1 ? directory.replace(/\/+$/, '') : directory;
}
