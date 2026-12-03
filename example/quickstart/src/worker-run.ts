import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { dockerTofuTarget, executionServices, type ExecutionTarget, type Isolation } from '@intelligent-iterations/ii-agent-runtime/pipeline';
import type { QuickstartRuntime } from './runtime.js';
import { noProgress, type Progress } from './terminal-style.js';
import { startToolGateway, type ToolGateway } from './tool-gateway.js';

export interface QuickstartRunOptions {
  runtime: QuickstartRuntime;
  report(line: string): void;
  /** Shows nothing by default. cli.ts passes a live progress line when output goes to a terminal. */
  progress?: Progress;
  /** Defaults to the Docker and OpenTofu target. Tests supply their own. */
  createTarget?: (parentDirectory: string) => ExecutionTarget;
}

interface AcquiredResources {
  parentDirectory: string;
  target?: ExecutionTarget;
  isolation?: Isolation;
  gateway?: ToolGateway;
}

const dockerTarget = (parentDirectory: string) =>
  dockerTofuTarget({ parent: parentDirectory, executablePath: process.env.PATH!, services: executionServices });

/** Provisions an isolated worker, runs the agent command against the gateway, and always cleans up. */
export async function runQuickstart(options: QuickstartRunOptions): Promise<void> {
  const acquired: AcquiredResources = { parentDirectory: mkdtempSync(join(tmpdir(), 'quickstart-')) };
  try {
    await executeAgent(acquired, options);
  } finally {
    await release(acquired, options.report);
  }
}

async function executeAgent(acquired: AcquiredResources, { runtime, report, progress = noProgress, createTarget = dockerTarget }: QuickstartRunOptions): Promise<void> {
  const signal = new AbortController().signal;
  const deadlineMs = Date.now() + runtime.worker.timeoutSeconds * 1_000;
  acquired.target = createTarget(acquired.parentDirectory);
  const worker = await progress.during('Starting the worker', () => acquired.target!.provision({
    ...runtime.worker,
    configurationDigest: `sha256:${createHash('sha256').update(JSON.stringify(runtime)).digest('hex')}`,
  }, { signal, deadlineMs }));
  await worker.load(resolve(runtime.agent.sourceDirectory));
  acquired.isolation = await worker.isolate();
  acquired.gateway = await startToolGateway({ runtime, address: acquired.isolation.address, deadlineMs, signal });
  await acquired.isolation.connect(acquired.gateway.port);
  const output = await progress.during('Running the agent', () => worker.run({
    command: runtime.agent.command, args: [...runtime.agent.args],
    input: JSON.stringify({ endpoint: acquired.gateway!.endpoint, token: acquired.gateway!.token, networkProbe: runtime.agent.networkProbe }),
    timeoutMs: Math.max(1, deadlineMs - Date.now()), maxOutputBytes: 65_536, signal,
  }));
  report(output.trimEnd());
  report('');
  // The agent reports what happened, one line per attempt. A line marked ! was not the expected outcome.
  if (output.split('\n').some(line => line.startsWith('  !'))) throw Error('The run did not go as expected: see the lines marked !');
}

/** Closes everything acquired, in order, and reports whether cleanup was confirmed. */
async function release(acquired: AcquiredResources, report: (line: string) => void): Promise<void> {
  let confirmed = true;
  for (const component of [acquired.isolation, acquired.gateway, acquired.target]) {
    try { await component?.close(); } catch { confirmed = false; }
  }
  if (!confirmed) throw Error(`Cleanup did not finish. Inspect ${acquired.parentDirectory}`);
  rmSync(acquired.parentDirectory, { recursive: true });
  report('Cleaned up the worker and everything it used.');
}
