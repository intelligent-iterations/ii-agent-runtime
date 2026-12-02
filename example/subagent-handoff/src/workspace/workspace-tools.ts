import { execFile } from 'node:child_process';
import { lstatSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';
import { defineTool, type ToolDefinition, type ToolOperation } from '@intelligent-iterations/ii-agent-runtime/runtime';
import { MAX_WORKSPACE_FILE_BYTES, WORKSPACE_PATH_PATTERN } from './workspace-tool-definition.js';
import { listFilesTool } from './list-files-tool.js';
import { readFileTool } from './read-file-tool.js';
import { writeFileTool } from './write-file-tool.js';
import { runScriptTool } from './run-script-tool.js';
import { handoffToCoderTool } from '../handoff/handoff-to-coder-tool.js';

export function projectName(root: string): string {
  try {
    const name = JSON.parse(readFileSync(`${root}/package.json`, 'utf8')).name;
    if (typeof name === 'string' && /^[A-Za-z0-9@][A-Za-z0-9@._/-]{0,213}$/.test(name)) return name;
  } catch {}
  return basename(root);
}

export const MAX_FILES = 2048;
const SKIPPED = new Set(['node_modules', 'dist', 'coverage']);
/** Never offered to agents: hidden files and folders anywhere (.env, .git, .github, .npmrc) and key files. */
export const PRIVATE = /(^|\/)\.|\.(pem|key|p12|pfx|jks|keystore)$/i;
const strip = (text: string) => text.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '');

/**
 * Every project file the agents may see, as a relative POSIX path. Symlinks, dependency and build folders,
 * hidden files and folders, and key files are skipped.
 */
export function projectFiles(root: string): string[] {
  const files: string[] = [];
  const walk = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((leftEntry, rightEntry) => leftEntry.name.localeCompare(rightEntry.name))) {
      if (SKIPPED.has(entry.name) || PRIVATE.test(entry.name)) continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) {
        const name = relative(root, path).split(sep).join('/');
        if (new RegExp(WORKSPACE_PATH_PATTERN).test(name) && !PRIVATE.test(name)) files.push(name);
      }
      if (files.length > MAX_FILES) throw Error(`Project has more than ${MAX_FILES} files; choose a smaller project root`);
    }
  };
  walk(root);
  return files;
}

/** Resolve a granted relative path and refuse anything that leaves the project through links. */
function inside(root: string, path: string, existing: boolean): string {
  const real = realpathSync(root);
  const target = join(real, ...path.split('/'));
  const resolvedParentDirectory = realpathSync(dirname(target));
  if (resolvedParentDirectory !== real && !resolvedParentDirectory.startsWith(real + sep)) throw Error('Path leaves the project');
  if (existing && lstatSync(target).isSymbolicLink()) throw Error('Symbolic links are not followed');
  return target;
}

export interface ScriptResult { script: string; exitCode: number; output: string }
/** `npm run <script>` in the project with a minimal environment: no model or cloud keys from this process. */
export function runScript(root: string, script: string): Promise<ScriptResult> {
  return new Promise(resolve => execFile('npm', ['run', '--silent', script], { cwd: root, timeout: 120_000, maxBuffer: 4_194_304,
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? root, NO_COLOR: '1', npm_config_update_notifier: 'false' } },
  (error, stdout, stderr) => resolve({ script, exitCode: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
    output: strip(`${stdout}${stderr}`).slice(-6000) })));
}

export interface HandoffRequest { project: string; summary: string; plan: string; files: string[] }

/**
 * Trusted, application-owned operations. The runtime checks the exact grant before any of these run.
 * Local tools need no secret; the runtime still requires a credential handle per call, which the
 * supervisor issues per run and never gives to an agent.
 */
export function workspaceTools(options: { root: string; name: string; onHandoff(request: HandoffRequest): string }) {
  const { root } = options;
  const check = (toolArguments: Readonly<Record<string, unknown>>) => {
    if (toolArguments.project !== options.name) throw Error('Unknown project');
  };
  const operations: Record<string, ToolOperation> = {
    [listFilesTool.name]: { ...listFilesTool.operation,
      async execute(input) { check(input); return { files: projectFiles(root) }; } },
    [readFileTool.name]: { ...readFileTool.operation,
      async execute(input) {
        check(input);
        const content = readFileSync(inside(root, input.path as string, true));
        return { path: input.path, truncated: content.length > MAX_WORKSPACE_FILE_BYTES, content: content.subarray(0, MAX_WORKSPACE_FILE_BYTES).toString('utf8') };
      } },
    [writeFileTool.name]: { ...writeFileTool.operation,
      async execute(input) {
        check(input);
        const target = inside(root, input.path as string, true);
        const temporary = `${target}.${process.pid}.tmp`;
        writeFileSync(temporary, input.content as string);
        renameSync(temporary, target);
        return { path: input.path, bytes: Buffer.byteLength(input.content as string) };
      } },
    [runScriptTool.name]: { ...runScriptTool.operation,
      async execute(input) { check(input); return runScript(root, input.script as string); } },
    [handoffToCoderTool.name]: { ...handoffToCoderTool.operation,
      async execute(input) {
        check(input);
        return { accepted: true, taskId: options.onHandoff(input as unknown as HandoffRequest), status: 'queued for coder' };
      } },
  };
  const tools = new Map<string, ToolDefinition>();
  for (const [name, operation] of Object.entries(operations)) tools.set(name, defineTool({ name, operation,
    credential: { provider: operation.provider, resource: 'local-project', key: 'run-handle', assignment: 'subagent-handoff' } }));
  return tools;
}
