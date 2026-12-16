import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dockerTofuTarget, executionServices } from '@intelligent-iterations/ii-agent-runtime/pipeline';
import { startToolGateway } from './tool-gateway.mjs';
import { sanitizeActivity } from '../worker/activity.mjs';

const workerDirectory = join(import.meta.dirname, '..', 'worker');
const WORKER_FILES = ['package.json', 'package-lock.json', 'agent.mjs', 'mcp.mjs', 'activity.mjs', 'thread-activity.mjs'];
const UNEXPECTED_OUTCOME = 'The run did not go as expected: see the lines marked !';
const SETUP_LOG = '/workspace/user/agent-runtime-setup.log';
const noProgress = { during: (_label, step) => step() };
const defaultDockerTarget = parentDirectory =>
  dockerTofuTarget({ parent: parentDirectory, executablePath: process.env.PATH, services: executionServices });

/**
 * Provisions an isolated worker, runs Codex in it against the gateway, and always cleans up.
 * The model key is read here, on the trusted side, and goes only to the gateway's upstream requests.
 * `dockerTarget` and `modelFetch` default to Docker and the network; tests replace them.
 * `progress` shows nothing unless run.mjs passes a live progress line for a terminal.
 */
export async function runCodexStarter({ runtime, report, progress = noProgress, dockerTarget = defaultDockerTarget, modelFetch, history }) {
  assertCodexVersion(runtime.harness.version);
  const acquired = { parentDirectory: mkdtempSync(join(tmpdir(), 'codex-starter-')) };
  try {
    await executeAgent(acquired, { runtime, report, progress, dockerTarget, modelFetch, history });
  } finally {
    try {
      await release(acquired, report);
      history?.record('supervisor', 'cleanup.completed');
    } catch (error) {
      history?.record('supervisor', 'cleanup.failed');
      throw error;
    } finally {
      if (history) recordGatewayUsage(acquired, history);
    }
  }
}

function recordGatewayUsage(acquired, history) {
  try {
    const usage = acquired.model?.snapshot();
    if (usage) history.record('gateway', 'model.usage', usage);
    const transfer = acquired.gateway?.snapshot();
    if (transfer) history.record('gateway', 'gateway.usage', transfer);
  } catch {
    history.record('supervisor', 'usage.unavailable');
  }
}

/** The worker installs Codex from its lockfile, so runtime.mjs must name the version that the lockfile pins. */
function assertCodexVersion(version) {
  const pinned = JSON.parse(readFileSync(join(workerDirectory, 'package.json'), 'utf8')).dependencies['@openai/codex'];
  if (pinned !== version) throw Error(`runtime.mjs asks for Codex ${version}, but worker/package.json pins ${pinned}. Change both, and run npm install --package-lock-only in worker/.`);
}

/** The worker receives the Codex launcher, the tool bridge and the lockfile, so host-files never enter it. */
function stageWorkerSource(parentDirectory) {
  const sourceDirectory = join(parentDirectory, 'agent-source');
  mkdirSync(sourceDirectory);
  for (const name of WORKER_FILES) copyFileSync(join(workerDirectory, name), join(sourceDirectory, name));
  return sourceDirectory;
}

async function executeAgent(acquired, { runtime, report, progress, dockerTarget, modelFetch, history }) {
  const signal = new AbortController().signal;
  const deadlineMs = Date.now() + runtime.worker.timeoutSeconds * 1_000;
  const worker = await prepareWorker(acquired, { runtime, report, progress, dockerTarget, history, signal, deadlineMs });
  const { gateway, toolCalls, modelRefusals } = await connectGateway(acquired, { runtime, modelFetch, history, signal, deadlineMs });

  // Leave time for Codex to report a timeout before the worker is stopped.
  const input = { endpoint: gateway.endpoint, token: gateway.token, version: runtime.harness.version, model: runtime.harness.model,
    task: runtime.task, timeoutMs: Math.max(1_000, deadlineMs - Date.now() - 15_000), ...(history ? { captureActivity: true } : {}) };
  history?.record('supervisor', 'agent.started');
  const agent = await runAgent(worker, { input, deadlineMs, signal, progress, history });
  history?.record('supervisor', agent.problem ? 'agent.failed' : 'agent.completed');
  reportOutcome(report, { toolCalls, agent, model: acquired.model, budget: runtime.budget, modelRefusals });
  if (agent.problem) throw Error(UNEXPECTED_OUTCOME);
}

async function prepareWorker(acquired, { runtime, report, progress, dockerTarget, history, signal, deadlineMs }) {
  acquired.target = dockerTarget(acquired.parentDirectory);
  const worker = await step('Could not start the worker', () => progress.during('Starting the worker', () => acquired.target.provision({
    ...runtime.worker,
    configurationDigest: `sha256:${createHash('sha256').update(JSON.stringify(runtime)).digest('hex')}`,
  }, { signal, deadlineMs, record: history ?? false })));
  history?.record('supervisor', 'worker.provisioned');
  await step('Could not load Codex into the worker', () => worker.load(stageWorkerSource(acquired.parentDirectory)));
  report('Installing Codex in the worker');
  await installCodex(worker, { signal, report, progress });
  report('');
  acquired.isolation = await step('Could not isolate the worker', () => worker.isolate());
  history?.record('supervisor', 'worker.isolated');
  return worker;
}

async function connectGateway(acquired, { runtime, modelFetch, history, signal, deadlineMs }) {
  acquired.model = executionServices.codexModelGateway({
    model: runtime.harness.model, apiKey: () => process.env.OPENAI_API_KEY, signal, limits: runtime.budget,
    ...(history ? { observe: (phase, data) => history.record('gateway', `model.request.${phase}`, data) } : {}),
    ...(modelFetch ? { fetch: modelFetch } : {}),
  });
  // The gateway answers a refused model request with a bare 502. Keep its reason here, on the trusted side, to print it.
  const modelRefusals = [];
  const recordedModel = Object.create(acquired.model);
  recordedModel.respond = async request => {
    try { return await acquired.model.respond(request); } catch (error) {
      modelRefusals.push(error instanceof Error && error.message ? error.message : 'unknown reason');
      history?.record('gateway', 'model.refused');
      throw error;
    }
  };
  const { gateway, toolCalls } = await step('Could not open the gateway', () =>
    startToolGateway({ runtime, address: acquired.isolation.address, deadlineMs, signal, model: recordedModel, history: history ?? false }));
  acquired.gateway = gateway;
  await step('Could not connect the worker to the gateway', () => acquired.isolation.connect(gateway.port));
  return { gateway, toolCalls, modelRefusals };
}

/** Runs one phase and says which phase failed. The runtime's own errors, such as "Process failed", name no step. */
async function step(description, action) {
  try { return await action(); }
  catch (error) { throw Error(`${description}: ${error instanceof Error ? error.message : String(error)}`); }
}

/** The runtime returns only an exit code and a timeout flag from setup; the installer's output stays in a log inside the worker. */
async function installCodex(worker, { signal, report, progress }) {
  const setup = await step('Could not install Codex', () => progress.during('Running npm ci', () =>
    worker.setup(['npm ci --no-audit --no-fund'], { signal, timeoutMs: 240_000 })));
  if (setup.exitCode === 0) return;
  report(setup.timedOut ? '  ! The Codex install did not finish within 240 seconds, or could not run'
    : `  ! The Codex install failed with exit code ${setup.exitCode}`);
  const log = await worker.run({ command: 'tail', args: ['-n', '30', SETUP_LOG], timeoutMs: 10_000, maxOutputBytes: 65_536, signal })
    .catch(() => '');
  const lines = withoutSecrets(log).split('\n').map(line => line.trimEnd()).filter(line => line.length);
  if (lines.length) report(`  installer output, last ${lines.length} lines:\n${lines.map(line => `    ${line}`).join('\n')}`);
  throw Error(UNEXPECTED_OUTCOME);
}

/** Returns Codex's final message, or the reason the run failed, with whatever the agent reported about it. */
async function runAgent(worker, { input, deadlineMs, signal, progress, history }) {
  let output;
  try {
    output = await progress.during('Running Codex', () => worker.run({ command: 'node', args: ['/workspace/repository/agent.mjs'], input: JSON.stringify(input),
      timeoutMs: Math.max(1, deadlineMs - Date.now()), maxOutputBytes: 1_048_576, signal }));
  } catch (error) {
    // The runtime discards the process's output when it exits non-zero or is stopped, so only its reason is known.
    history?.record('codex', 'capture.incomplete');
    return { problem: `  ! Codex could not be run in the worker: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (history) output = recordCodexActivity(output, history, input.token);
  // The agent starts a failure report with "  !"; Codex's own message never does.
  return output.startsWith('  !') ? { problem: output.trimEnd() } : { message: output };
}

function recordCodexActivity(raw, history, gatewayToken) {
  let response;
  try { response = JSON.parse(raw); } catch {}
  const output = typeof response?.output === 'string' ? response.output : '  ! Codex returned an invalid activity report.';
  const activity = sanitizeActivity(response?.activity);
  let partial = !response?.activity || activity.partial;
  for (const event of activity.events) {
    if (gatewayToken && JSON.stringify(event).includes(gatewayToken)) partial = true;
    else history.record('codex', event.type, event);
  }
  if (partial) history.record('codex', 'capture.incomplete');
  return output;
}

function withoutSecrets(text) {
  return text.replace(/Bearer\s+[A-Za-z0-9._~+\/=-]+/gi, 'Bearer [removed]').replace(/\bsk-[A-Za-z0-9_-]{8,}/g, '[key removed]')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '');
}

/** What the gateway recorded first, then what Codex said (or why the run failed), then what the model cost. */
function reportOutcome(report, { toolCalls, agent, model, budget, modelRefusals }) {
  report(toolCalls.length ? toolCallLines(toolCalls).join('\n') : '  (Codex made no tool calls)');
  report('');
  if (modelRefusals.length) {
    report(`  ! The gateway refused ${modelRefusals.length} model request${modelRefusals.length === 1 ? '' : 's'}: ${[...new Set(modelRefusals)].join('; ')}`);
  }
  if (agent.problem) {
    report(agent.problem);
  } else {
    report('Codex said:');
    report(agent.message.trimEnd().split('\n').map(line => `  ${line}`).join('\n'));
  }
  report('');
  const { usage, usageComplete, reportedRequests } = model.snapshot();
  if (usageComplete && reportedRequests > 0) {
    const dollars = (usage.inputTokens * budget.inputMicrousdPerMillionTokens + usage.outputTokens * budget.outputMicrousdPerMillionTokens) / 1e12;
    report(`Model use: ${reportedRequests} requests, ${usage.inputTokens} input and ${usage.outputTokens} output tokens, about $${dollars.toFixed(3)}.`);
  }
}

/** One aligned line per call the gateway recorded. A line marked ! is a call that failed for a reason other than the grant. */
function toolCallLines(toolCalls) {
  const labelWidth = Math.max(...toolCalls.map(call => `read ${call.path}`.length)) + 3;
  return toolCalls.map(call => {
    const [mark, verdict, detail] = call.verdict === 'allowed' ? ['✓', 'allowed', '']
      : call.verdict === 'refused' ? ['✗', 'refused', 'not in the grant']
      : ['!', 'failed', call.status === 400 ? 'the path is not valid' : 'the tool could not read the file'];
    return `  ${mark} ${`read ${call.path}`.padEnd(labelWidth)}${verdict.padEnd(10)}${detail}`.trimEnd();
  });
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
