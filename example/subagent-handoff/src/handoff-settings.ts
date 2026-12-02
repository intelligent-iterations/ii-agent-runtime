import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { LiveModelConfig } from './agents/handoff-model-session.js';
import { PRIVATE, projectFiles } from './workspace/workspace-tools.js';

export const DEFAULT_TASK = 'The test script fails. Investigate the cause and hand a precise fix to the coder.';

export interface HandoffConfig {
  root: string;
  files: string[];
  task: string;
  testScript: string;
  /** Exact files the coder may ever write; undefined with --broad. */
  writable?: string[];
  model: string;
  inputMicrousdPerMillionTokens: number;
  outputMicrousdPerMillionTokens: number;
}

/** This example's own folder, from src/ (tsx) or dist/src/ (compiled). */
export function exampleRoot(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return basename(dirname(here)) === 'dist' ? dirname(dirname(here)) : dirname(here);
}

function readConfig(path: string): Record<string, unknown> {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') throw Error(`Config file not found: ${path}. Create it with: cp config.example.json config.json`);
    throw Error(`${path} is not valid JSON: ${error instanceof Error ? error.message : 'parse error'}`);
  }
}

/** The model ID and its two rates. Adds a problem per field that cannot work for a live run. */
function modelSettings(rawModelSettings: Record<string, unknown>, problems: string[]): LiveModelConfig {
  const model = typeof rawModelSettings.model === 'string' ? rawModelSettings.model : '';
  const rate = (key: 'inputMicrousdPerMillionTokens' | 'outputMicrousdPerMillionTokens') => Number(rawModelSettings[key]);
  if (!model || model.includes('YOUR_')) problems.push('model: set an OpenAI model ID, for example "gpt-5.6-terra"');
  for (const key of ['inputMicrousdPerMillionTokens', 'outputMicrousdPerMillionTokens'] as const)
    if (!Number.isSafeInteger(rate(key)) || rate(key) <= 0) problems.push(`${key}: set the model's price in micro-USD per 1M tokens ($1 = 1000000)`);
  return { model, inputMicrousdPerMillionTokens: rate('inputMicrousdPerMillionTokens'), outputMicrousdPerMillionTokens: rate('outputMicrousdPerMillionTokens') };
}

const fail = (path: string, problems: readonly string[]) => {
  if (problems.length) throw Error(`${path}: ${problems.length} problem(s)\n${problems.map(item => `  - ${item}`).join('\n')}`);
};

/** The model and prices the demo uses: from config.example.json, or from the file passed with --config. */
export function loadModelSettings(path: string): LiveModelConfig {
  const problems: string[] = [];
  const settings = modelSettings(readConfig(path), problems);
  fail(path, problems);
  return settings;
}

/**
 * Read and check config.json. Every problem is reported at once; the model key is checked last, and only
 * for a live run, so `--analyze` works without a key or prices.
 */
export function loadConfig(path: string, options: { live: boolean; broad: boolean; exampleRoot?: string }): HandoffConfig {
  const rawSettings = readConfig(path);
  const problems: string[] = [];
  const root = resolve(dirname(path), String(rawSettings.project ?? '.'));
  const { files, scripts } = inspectProject(root, options.exampleRoot, problems);
  const testScript = String(rawSettings.testScript ?? 'test');
  if (files.length && !Object.hasOwn(scripts, testScript))
    problems.push(`testScript: "${testScript}" is not a script in package.json (scripts: ${Object.keys(scripts).join(', ') || 'none'})`);

  const writable = options.broad ? undefined : writablePaths(rawSettings.coderWritablePaths, { root, files }, problems);
  // --analyze needs no model or prices.
  const settings = handoffModelSettings(rawSettings, options.live, problems);
  fail(path, problems);
  return { root, files, task: String(rawSettings.task ?? DEFAULT_TASK), testScript, ...(writable ? { writable } : {}), ...settings };
}

function handoffModelSettings(rawModelSettings: Record<string, unknown>, live: boolean, problems: string[]): LiveModelConfig {
  const settings = modelSettings(rawModelSettings, live ? problems : []);
  if (live && !process.env.OPENAI_API_KEY) problems.push('OPENAI_API_KEY is not set on this host (--analyze needs no key)');
  return settings;
}

interface HandoffProject { files: string[]; scripts: Record<string, unknown> }

function inspectProject(root: string, exampleDirectory: string | undefined, problems: string[]): HandoffProject {
  const project: HandoffProject = { files: [], scripts: {} };
  const packageFile = join(root, 'package.json');
  const layoutProblem = projectLayoutProblem(root, packageFile, exampleDirectory);
  if (layoutProblem) {
    problems.push(layoutProblem);
    return project;
  }
  try { project.scripts = JSON.parse(readFileSync(packageFile, 'utf8')).scripts ?? {}; }
  catch { problems.push(`project: ${packageFile} is not valid JSON`); }
  try { project.files = projectFiles(root); }
  catch (error) { problems.push(`project: ${error instanceof Error ? error.message : 'unreadable'}`); }
  return project;
}

function projectLayoutProblem(root: string, packageFile: string, exampleDirectory?: string): string | undefined {
  if (!existsSync(root) || !statSync(root).isDirectory()) return `project: ${root} is not a directory`;
  if (!existsSync(packageFile)) return `project: ${root} has no package.json`;
  const project = realpathSync(root);
  const example = realpathSync(exampleDirectory ?? exampleRoot());
  if (example === project || example.startsWith(project + sep))
    return `project: this example folder is inside the project (${relative(project, example) || '.'}). ` +
      'Move the example outside the project, for example next to it, so the agents and your test runner do not see its files';
}

interface VisibleProject { root: string; files: string[] }

function writablePaths(listed: unknown, project: VisibleProject, problems: string[]): string[] | undefined {
  if (!Array.isArray(listed) || !listed.length || listed.some(item => typeof item !== 'string')) {
    problems.push('coderWritablePaths: list the exact files the coder may ever edit, for example ["src/cart.js"], or pass --broad');
    return;
  }
  const writable = [...new Set((listed as string[]).map(item => item.replace(/^(\.\/)+/, '')))];
  if (project.files.length) {
    for (const item of writable) {
      const problem = writablePathProblem(item, project);
      if (problem) problems.push(`coderWritablePaths: "${item}" ${problem}`);
    }
  }
  return writable;
}

function writablePathProblem(item: string, { root, files }: VisibleProject): string | undefined {
  if (/[*?[\]{}]/.test(item)) return 'is a pattern; list exact files (no globs)';
  const path = join(root, item);
  if (item.endsWith('/') || (existsSync(path) && statSync(path).isDirectory()))
    return 'is a directory; list the exact files in it';
  if (PRIVATE.test(item)) return 'is a hidden or key file; agents never see those';
  if (files.includes(item)) return;
  const similar = files.filter(file => basename(file) === basename(item));
  return `is not a project file${similar.length ? ` (did you mean ${similar.slice(0, 3).join(', ')}?)` : ''}`;
}
