import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// The Codex starter in templates/codex copies settings and files from example/cloud-logging-agent (which runs Codex in a
// Docker worker through the model gateway) and from the stand-in starter. These tests fail when the copies drift.
const root = fileURLToPath(new URL('../../', import.meta.url));
const read = (path: string) => readFileSync(`${root}${path}`, 'utf8');
const template = (path: string) => read(`templates/codex/${path}`);
const standIn = (path: string) => read(`templates/quickstart/${path}`);
const logging = (path: string) => read(`example/cloud-logging-agent/${path}`);
const loggingSettings = () => JSON.parse(logging('config.example.json')) as Record<string, unknown>;

/** One setting such as `memoryMiB: 512` from a JavaScript or TypeScript source file. */
function setting(source: string, key: string): string {
  const match = source.match(new RegExp(`\\b${key}: ('[^']*'|[0-9_]+)`));
  assert.ok(match, `${key} is missing`);
  return match[1]!.replaceAll('_', '').replaceAll("'", '');
}

const withoutWorkerName = (source: string) => source.replaceAll('codex-starter-worker', 'WORKER').replaceAll('cloud-logging-codex-worker', 'WORKER');

test('the starter pins the Codex version that example/cloud-logging-agent pins, in the runtime, the package and the lockfile', () => {
  const version = setting(template('runtime.mjs'), 'version');
  assert.equal(version, '0.159.2');
  assert.ok(logging('worker/run.mjs').includes(`'codex-cli ${version}'`));
  assert.equal(withoutWorkerName(template('worker/package.json')), withoutWorkerName(logging('worker/package.json')));
  assert.equal(withoutWorkerName(template('worker/package-lock.json')), withoutWorkerName(logging('worker/package-lock.json')));
  assert.equal(JSON.parse(template('worker/package.json')).dependencies['@openai/codex'], version);
});

test('the starter worker image and Linux host images are the digests the examples use', () => {
  assert.equal(setting(template('runtime.mjs'), 'image'), loggingSettings().image);
  const fromLines = (dockerfile: string) => dockerfile.split('\n').filter(line => line.startsWith('FROM '));
  assert.deepEqual(fromLines(template('linux-host/Dockerfile')), fromLines(logging('linux-host/Dockerfile')));
  assert.equal(template('linux-host/Dockerfile'), standIn('linux-host/Dockerfile'));
});

test('the starter model and price settings are the ones in example/cloud-logging-agent/config.example.json', () => {
  const runtime = template('runtime.mjs');
  const example = loggingSettings();
  assert.equal(setting(runtime, 'model'), example.model);
  for (const key of ['inputMicrousdPerMillionTokens', 'outputMicrousdPerMillionTokens']) assert.equal(Number(setting(runtime, key)), example[key], key);
});

test('the default budget is tight: a few requests and at most 50 US cents, with the limits the model budget requires', () => {
  const runtime = template('runtime.mjs');
  const limits = ['maxModelRequests', 'maxInputTokensPerRequest', 'maxOutputTokensPerRequest', 'maxModelCostMicrousdPerRun',
    'inputMicrousdPerMillionTokens', 'outputMicrousdPerMillionTokens'];
  const budget = Object.fromEntries(limits.map(key => [key, Number(setting(runtime, key))]));
  assert.ok(budget.maxModelRequests! <= 6);
  assert.equal(budget.maxInputTokensPerRequest, Number(setting(logging('src/runtime.ts'), 'maxInputTokensPerRequest')));
  assert.equal(budget.maxOutputTokensPerRequest, Number(setting(logging('src/runtime.ts'), 'maxOutputTokensPerRequest')));
  assert.ok(budget.maxModelCostMicrousdPerRun! <= 500_000);
  // Every cap is below the one example/cloud-logging-agent uses for a real analysis.
  const loggingRuntime = logging('src/runtime.ts');
  for (const key of limits.slice(0, 4)) assert.ok(budget[key]! <= Number(setting(loggingRuntime, key)), key);
});

test('the starter launches Codex with the example\'s gateway provider, tool bridge and flags', () => {
  const lines = (source: string, pattern: RegExp) => source.split('\n').map(line => line.trim().replace('${input.endpoint}', '${endpoint}')).filter(line => pattern.test(line));
  assert.deepEqual(lines(template('worker/agent.mjs'), /^'model_providers\.gateway\./), lines(logging('worker/run.mjs'), /^'model_providers\.gateway\./));
  assert.deepEqual(lines(template('worker/agent.mjs'), /^web_search|^model_provider:/), lines(logging('worker/run.mjs'), /^web_search|^model_provider:/));
  const flags = (source: string) => source.match(/const args = \[([\s\S]*?)\];/)?.[1]?.replace(/\s+/g, ' ').replace('input.model', 'model');
  assert.ok(flags(template('worker/agent.mjs'))?.includes('--sandbox'));
  assert.equal(flags(template('worker/agent.mjs')), flags(logging('worker/run.mjs')));
  assert.equal(template('worker/mcp.mjs'), logging('worker/mcp.mjs').replace("'cloud-logging'", "'host-files'"));
  assert.match(template('worker/agent.mjs'), /'mcp_servers\.host_files\.env_vars': \['AGENT_GATEWAY_URL', 'AGENT_GATEWAY_TOKEN'\]/);
});

test('the starter host files, tool and macOS launcher match the stand-in starter, and the launcher adds only the key by name', () => {
  for (const file of ['host-files/welcome.txt', 'host-files/private-notes.txt', 'read-host-file-tool.mjs']) assert.equal(template(file), standIn(file), file);
  const added = template('support/linux-host.mjs').split('\n').filter(line => !standIn('support/linux-host.mjs').split('\n').includes(line));
  assert.deepEqual(added.map(line => line.trim()).filter(line => !line.startsWith('//')),
    ["'--workdir', starterDirectory, '--env', `TMPDIR=${temporaryDirectory}`,", "'--env', 'OPENAI_API_KEY', image, 'node', entryPoint];"]);
});

test('the starter prints the stand-in starter\'s header and closing lines, with its own Agent and Budget lines', () => {
  for (const line of ['Starting an isolated worker: ${worker.cpu} CPU, ${worker.memoryMiB} MiB, ${timeLimit(worker.timeoutSeconds)}',
    "Grant: read ${tool.grantedPaths.join(', ')}", 'return seconds % 60 === 0 ? `${seconds / 60} minute limit` : `${seconds} second limit`;']) {
    assert.ok(standIn('run.mjs').includes(line), line);
    assert.ok(template('run.mjs').includes(line), line);
  }
  const closing = "report('Cleaned up the worker and everything it used.')";
  assert.ok(standIn('support/worker-run.mjs').includes(closing));
  assert.ok(template('support/worker-run.mjs').includes(closing));
  assert.ok(template('run.mjs').includes('Agent: Codex ${harness.version}, model ${harness.model}'));
  assert.ok(template('run.mjs').includes('Budget: up to ${budget.maxModelRequests} requests and $${(budget.maxModelCostMicrousdPerRun / 1e6).toFixed(2)} for this run'));
  // Progress chatter from the first version of the output is gone from both starters.
  for (const old of ['Provisioning an isolated worker', 'Loaded the agent into the worker', 'Isolated the worker', 'The gateway handled'])
    for (const file of ['support/worker-run.mjs', 'run.mjs']) assert.ok(!template(file).includes(old) && !standIn(file).includes(old), `${file}: ${old}`);
});
