import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { exampleRoot } from '../handoff-settings.js';

export interface AgentStep { tool: string; target: string; status: number; exitCode?: number }
export interface AgentResult { status: string; text: string; steps: AgentStep[] }

/** The agent loop both agents run (worker/agent.mjs), as run telemetry names it. It ships with this example, so it has the example's version. */
export function agentHarness(model: string) {
  const { version } = JSON.parse(readFileSync(join(exampleRoot(), 'package.json'), 'utf8')) as { version: string };
  return { name: 'subagent-handoff-agent', version, model };
}

/** Agents get a gateway endpoint and token on stdin; their environment carries no keys from this process. */
export const agentEnvironment = (): Record<string, string> => ({ PATH: process.env.PATH ?? '' });

interface AgentWorkerInput {
  endpoint: string;
  token: string;
  model: string;
  instructions: string;
  task: string;
}

export function runAgent(workerInvocation: AgentWorkerInput, signal: AbortSignal, timeoutMs: number): Promise<AgentResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL('../../worker/agent.mjs', import.meta.url))],
      { env: agentEnvironment(), stdio: ['pipe', 'pipe', 'pipe'], signal, timeout: timeoutMs });
    let stdout = '', stderr = '';
    child.stdout.on('data', data => { if (stdout.length < 1_048_576) stdout += data; });
    child.stderr.on('data', data => { if (stderr.length < 65_536) stderr += data; });
    child.on('error', reject);
    child.on('close', code => {
      try {
        if (code !== 0) {
          // Report the thrown error line, not the trailing stack frames.
          const lines = stderr.trim().split('\n').map(line => line.trim());
          throw Error(`Agent exited with ${code}: ${lines.find(line => /^\w*Error\b/.test(line)) ?? lines.at(-1) ?? ''}`);
        }
        resolve(JSON.parse(stdout.trim().split('\n').at(-1)!));
      } catch (error) { reject(error); }
    });
    child.stdin.end(JSON.stringify(workerInvocation));
  });
}
