import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { dockerTofuTarget, executionServices, type ExecutionTarget, type Isolation } from '@intelligent-iterations/ii-agent-runtime/pipeline';
import type { QuickstartRuntime } from './runtime.js';
import { startToolGateway, type ToolGateway } from './tool-gateway.js';

export interface QuickstartRunOptions {
  runtime: QuickstartRuntime;
  report(line: string): void;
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

async function executeAgent(acquired: AcquiredResources, { runtime, report, createTarget = dockerTarget }: QuickstartRunOptions): Promise<void> {
  const signal = new AbortController().signal;
  const deadlineMs = Date.now() + runtime.worker.timeoutSeconds * 1_000;
  acquired.target = createTarget(acquired.parentDirectory);
  report('Provisioning an isolated worker');
  const worker = await acquired.target.provision({
    ...runtime.worker,
    configurationDigest: `sha256:${createHash('sha256').update(JSON.stringify(runtime)).digest('hex')}`,
  }, { signal, deadlineMs });
  await worker.load(resolve(runtime.agent.sourceDirectory));
  report('Loaded the agent into the worker');
  acquired.isolation = await worker.isolate();
  acquired.gateway = await startToolGateway({ runtime, address: acquired.isolation.address, deadlineMs, signal });
  await acquired.isolation.connect(acquired.gateway.port);
  report(`Isolated the worker. Its only route out is the gateway at ${acquired.gateway.endpoint}`);
  report('');
  const output = await worker.run({
    command: runtime.agent.command, args: [...runtime.agent.args],
    input: JSON.stringify({ endpoint: acquired.gateway.endpoint, token: acquired.gateway.token, networkProbe: runtime.agent.networkProbe }),
    timeoutMs: Math.max(1, deadlineMs - Date.now()), maxOutputBytes: 65_536, signal,
  });
  report(output.trimEnd().split('\n').map(line => `  agent: ${line}`).join('\n'));
  report('');
  report(`The gateway handled ${acquired.gateway.snapshot().requests} requests.`);
}

/** Closes everything acquired, in order, and reports whether cleanup was confirmed. */
async function release(acquired: AcquiredResources, report: (line: string) => void): Promise<void> {
  let confirmed = true;
  for (const component of [acquired.isolation, acquired.gateway, acquired.target]) {
    try { await component?.close(); } catch { confirmed = false; }
  }
  if (!confirmed) throw Error(`Cleanup did not finish. Inspect ${acquired.parentDirectory}`);
  rmSync(acquired.parentDirectory, { recursive: true });
  report('Cleaned up the worker, its isolation, the gateway, and temporary files.');
}
