import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { dockerTofuTarget, executionServices } from '@intelligent-iterations/ii-agent-runtime/pipeline';
import { startToolGateway } from './tool-gateway.mjs';

const dockerTarget = parentDirectory =>
  dockerTofuTarget({ parent: parentDirectory, executablePath: process.env.PATH, services: executionServices });

/** Shows nothing while a step runs. run.mjs passes a live progress line when output goes to a terminal. */
const noProgress = { during: (_label, step) => step() };

/** Provisions an isolated worker, runs the agent command against the gateway, and always cleans up. */
export async function runQuickstart({ runtime, report, progress = noProgress }) {
  const acquired = { parentDirectory: mkdtempSync(join(tmpdir(), 'quickstart-')) };
  try {
    await executeAgent(acquired, { runtime, report, progress });
  } finally {
    await release(acquired, report);
  }
}

/** The worker receives a folder with the agent file alone, so host-files never enter it. */
function stageAgentSource(parentDirectory, agentFile) {
  const sourceDirectory = join(parentDirectory, 'agent-source');
  mkdirSync(sourceDirectory);
  copyFileSync(agentFile, join(sourceDirectory, basename(agentFile)));
  return sourceDirectory;
}

async function executeAgent(acquired, { runtime, report, progress }) {
  const signal = new AbortController().signal;
  const deadlineMs = Date.now() + runtime.worker.timeoutSeconds * 1_000;
  acquired.target = dockerTarget(acquired.parentDirectory);
  const worker = await progress.during('Starting the worker', () => acquired.target.provision({
    ...runtime.worker,
    configurationDigest: `sha256:${createHash('sha256').update(JSON.stringify(runtime)).digest('hex')}`,
  }, { signal, deadlineMs }));
  await worker.load(stageAgentSource(acquired.parentDirectory, runtime.agent.sourceFile));
  acquired.isolation = await worker.isolate();
  acquired.gateway = await startToolGateway({ runtime, address: acquired.isolation.address, deadlineMs, signal });
  await acquired.isolation.connect(acquired.gateway.port);
  const output = await progress.during('Running the agent', () => worker.run({
    command: runtime.agent.command, args: [...runtime.agent.args],
    input: JSON.stringify({ endpoint: acquired.gateway.endpoint, token: acquired.gateway.token, networkProbe: runtime.agent.networkProbe }),
    timeoutMs: Math.max(1, deadlineMs - Date.now()), maxOutputBytes: 65_536, signal,
  }));
  report(output.trimEnd());
  report('');
  // The agent reports what happened, one line per attempt. A line marked ! was not the expected outcome.
  if (output.split('\n').some(line => line.startsWith('  !'))) throw Error('The run did not go as expected: see the lines marked !');
}

/** Closes everything acquired, in order, and reports whether cleanup was confirmed. */
async function release(acquired, report) {
  let confirmed = true;
  for (const component of [acquired.isolation, acquired.gateway, acquired.target]) {
    try { await component?.close(); } catch { confirmed = false; }
  }
  if (!confirmed) throw Error(`Cleanup did not finish. Inspect ${acquired.parentDirectory}`);
  rmSync(acquired.parentDirectory, { recursive: true });
  report('Cleaned up the worker and everything it used.');
}
