import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dockerTofuTarget, executionServices, type ExecutionTarget, type Isolation, type Worker, type WorkerResources } from '@intelligent-iterations/ii-agent-runtime/pipeline';
import type { RunTelemetryObservation } from '@intelligent-iterations/ii-agent-runtime/runtime';
import { validateCodexSettings, type CloudLoggingSettings } from '../cloud-logging-settings.js';
import { cloudLoggingRuntime } from '../runtime.js';
import type { CloudLoggingQuery } from '../logging/cloud-logging-query.js';
import type { CloudLoggingGateway, CloudLoggingGatewayBinding } from '../logging/cloud-logging-gateway.js';
import { loadWorkerFiles } from './worker-files.js';

// The worker installs Codex from its lockfile, and run.mjs checks that it is this version.
const CODEX_VERSION: string = JSON.parse(readFileSync(new URL('../../worker/package.json', import.meta.url), 'utf8')).dependencies['@openai/codex'];

/** What the run journal says about a Codex run: the harness and model, and the isolated worker's image and limits. */
export function codexRunContext(settings: CloudLoggingSettings) {
  const { sandbox, codex } = cloudLoggingRuntime(settings);
  return {
    ...(codex.model ? { harness: { name: 'codex', version: CODEX_VERSION, model: codex.model } } : {}),
    ...(sandbox.image ? { worker: { ...sandbox, image: sandbox.image } } : {}),
    limits: codex.budget,
  };
}

function createCodexRuntime(settings: CloudLoggingSettings, parentDirectory: string, { signal, telemetry }: Pick<CodexRunOptions, 'signal' | 'telemetry'>) {
  const { sandbox, codex } = cloudLoggingRuntime(settings);
  const resources: WorkerResources = {
    ...sandbox,
    image: sandbox.image!,
    configurationDigest: `sha256:${createHash('sha256').update(JSON.stringify(settings)).digest('hex')}`,
  };
  const target = dockerTofuTarget({ parent: parentDirectory, executablePath: process.env.PATH!, services: executionServices });
  const openModel = () => executionServices.codexModelGateway({
    model: codex.model!,
    apiKey: () => process.env.OPENAI_API_KEY!,
    signal,
    limits: {
      ...codex.budget,
      inputMicrousdPerMillionTokens: settings.inputMicrousdPerMillionTokens!,
      outputMicrousdPerMillionTokens: settings.outputMicrousdPerMillionTokens!,
    },
  });
  return { target, resources, openModel };
}

interface CodexRunOptions {
  query: CloudLoggingQuery;
  signal: AbortSignal;
  openGateway(binding: CloudLoggingGatewayBinding): Promise<CloudLoggingGateway>;
  reportGrant(): void;
  progress(line: string): void;
  telemetry: RunTelemetryObservation;
}

interface CodexWorkerRun {
  parentDirectory: string;
  deadlineMs: number;
  target?: ExecutionTarget;
  isolation?: Isolation;
  gateway?: CloudLoggingGateway;
}

export async function runCodexWorker(settings: CloudLoggingSettings, runOptions: CodexRunOptions): Promise<void> {
  const deadlineMs = Date.now() + cloudLoggingRuntime(settings).sandbox.timeoutSeconds * 1_000;
  assertCodexHost(settings);
  const run: CodexWorkerRun = {
    parentDirectory: mkdtempSync(join(tmpdir(), 'cloud-logging-agent-')),
    deadlineMs,
  };
  try {
    await executeWorker(run, settings, runOptions);
  } finally {
    try {
      await closeWorker(run);
      runOptions.telemetry.record('supervisor', 'cleanup.completed');
    } catch (error) {
      runOptions.telemetry.record('supervisor', 'cleanup.failed');
      throw error;
    }
  }
}

function assertCodexHost(settings: CloudLoggingSettings): void {
  if (process.platform !== 'linux' || settings.execution !== 'local-linux-docker') {
    throw Error(process.platform === 'linux' ? 'Set "execution": "local-linux-docker" in config.json; there is no host-shell fallback'
      : 'Codex runs only on a Linux Docker host. On macOS, use: npm run start:linux -- --minutes 60');
  }
  validateCodexSettings(settings);
  if (!process.env.OPENAI_API_KEY) throw Error('Set OPENAI_API_KEY on the trusted host for a Codex run');
}

async function executeWorker(run: CodexWorkerRun, settings: CloudLoggingSettings, runOptions: CodexRunOptions): Promise<void> {
  const { signal, telemetry } = runOptions;
  const { deadlineMs } = run;
  const runtime = createCodexRuntime(settings, run.parentDirectory, runOptions);
  run.target = runtime.target;
  runOptions.progress('Preparing isolated Codex worker...');
  const worker = await runtime.target.provision(runtime.resources, { signal, deadlineMs });
  telemetry.record('supervisor', 'worker.provisioned');
  await installWorker(worker, signal);
  const isolation = await worker.isolate();
  run.isolation = isolation;
  telemetry.record('supervisor', 'worker.isolated');
  const model = runtime.openModel();
  const gateway = await runOptions.openGateway({ address: isolation.address, model, deadlineMs });
  run.gateway = gateway;
  runOptions.reportGrant();
  await isolation.connect(gateway.port);
  telemetry.record('supervisor', 'agent.started');
  let output: string;
  try {
    output = await worker.run({
      command: 'node', args: ['/workspace/repository/run.mjs'],
      input: JSON.stringify({ endpoint: gateway.endpoint, token: gateway.token, model: settings.model, query: runOptions.query }),
      timeoutMs: Math.max(1, deadlineMs - Date.now()), maxOutputBytes: 1_048_576, signal,
    });
  } catch (error) {
    telemetry.record('supervisor', 'agent.failed');
    throw error;
  }
  telemetry.record('supervisor', 'agent.completed');
  runOptions.progress(output);
}

async function installWorker(worker: Worker, signal: AbortSignal): Promise<void> {
  await loadWorkerFiles(worker);
  const setup = await worker.setup(['npm ci --no-audit --no-fund'], { signal, timeoutMs: 240_000 });
  if (setup.exitCode !== 0) throw Error('Worker dependency installation failed');
}

async function closeWorker(run: CodexWorkerRun): Promise<void> {
  // Disconnect first, then attempt to close every acquired component.
  let cleaned = true;
  for (const component of [run.isolation, run.gateway, run.target]) {
    if (!await closeComponent(component)) cleaned = false;
  }
  if (!cleaned) throw Error(`Cleanup incomplete; inspect ${run.parentDirectory}`);
  rmSync(run.parentDirectory, { recursive: true });
}

async function closeComponent(component: { close(): Promise<void> } | undefined): Promise<boolean> {
  try { await component?.close(); return true; }
  catch { return false; }
}
