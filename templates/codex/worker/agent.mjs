// Runs the Codex CLI inside the worker. The worker holds only the gateway address and a short-lived gateway token:
// Codex reaches the model through the gateway's /v1 endpoint and the tool through worker/mcp.mjs. Never put a model key here.
//
// The host can request Codex's final report alongside its structured activity. A report beginning with "  !" marks
// a failure. Exit successfully so the runtime returns the failure report instead of discarding the subprocess output.
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { collectActivity, mergeThreadActivity } from './activity.mjs';
import { collectThreadActivity } from './thread-activity.mjs';

const TAIL_LINES = 30;
const CAPTURE_CHARACTERS = 262_144;

let raw = '';
for await (const chunk of process.stdin) { raw += chunk; if (raw.length > 65_536) throw Error('Input too large'); }
const { endpoint, token, version, model, task, timeoutMs, captureActivity } = JSON.parse(raw);

const outcome = await runCodex().catch(error => ({ problem: `The Codex launcher failed: ${describe(error)}` }));
const output = formatOutcome(outcome);
if (captureActivity) {
  process.stdout.write(JSON.stringify({ output: output.slice(0, 65_536), activity: outcome.activity }));
} else {
  process.stdout.write(output);
}

function formatOutcome(result) {
  if (!result.problem) return redact(result.message).trimStart();
  const lines = [`  ! ${redact(result.problem)}`];
  for (const [label, text] of [['stderr', result.stderr], ['stdout', result.stdout]]) {
    const entries = tail(text);
    if (entries.length) lines.push(`  ${label}, last ${entries.length} lines:\n${entries.map(line => `    ${line}`).join('\n')}`);
  }
  return lines.join('\n') + '\n';
}

async function runCodex() {
  const home = '/workspace/user/codex-starter';
  mkdirSync(`${home}/codex`, { recursive: true, mode: 0o700 });
  const environment = { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: home, CODEX_HOME: `${home}/codex`,
    AGENT_GATEWAY_URL: endpoint, AGENT_GATEWAY_TOKEN: token };
  const binary = '/workspace/repository/node_modules/.bin/codex';
  let installed;
  try {
    installed = execFileSync(binary, ['--version'], { env: environment, stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 }).toString().trim();
  } catch (error) {
    return { problem: `Codex did not start: ${describe(error)}`, stderr: String(error.stderr ?? ''), stdout: String(error.stdout ?? '') };
  }
  if (installed !== `codex-cli ${version}`) return { problem: `Codex version is ${installed.replace(/^codex-cli /, '')}, expected ${version}` };

  const runTimeoutMs = timeoutMs ?? 300_000;
  const collector = captureActivity ? collectActivity() : undefined;
  const { captured, exit, timedOut } = await executeCodex({ binary, args: codexArguments(), environment, runTimeoutMs, collector });
  const report = collector ? finishActivity(collector, environment.CODEX_HOME) : undefined;
  const diagnostics = report ? { ...captured, activity: report.activity } : captured;
  if (exit.startError) return { problem: `Codex did not start: ${describe(exit.startError)}`, ...diagnostics };
  if (timedOut) return { problem: `Codex did not finish within ${Math.round(runTimeoutMs / 1_000)} seconds`, ...diagnostics };
  if (exit.code !== 0) return { problem: exit.signal ? `Codex was stopped by ${exit.signal}` : `Codex exited with code ${exit.code}`, ...diagnostics };
  if (report && !report.message.trim()) return { problem: 'Codex did not emit a final response.', ...diagnostics };
  return report ?? { message: captured.stdout };
}

function codexArguments() {
  const configuration = {
    model_provider: 'gateway',
    'model_providers.gateway.name': 'II Agent Runtime',
    'model_providers.gateway.base_url': `${endpoint}/v1`,
    'model_providers.gateway.env_key': 'AGENT_GATEWAY_TOKEN',
    'model_providers.gateway.wire_api': 'responses',
    'model_providers.gateway.requires_openai_auth': false,
    'model_providers.gateway.supports_websockets': false,
    'model_providers.gateway.request_max_retries': 0,
    'model_providers.gateway.stream_max_retries': 0,
    'mcp_servers.host_files.command': 'node',
    'mcp_servers.host_files.args': ['/workspace/repository/mcp.mjs'],
    'mcp_servers.host_files.env_vars': ['AGENT_GATEWAY_URL', 'AGENT_GATEWAY_TOKEN'],
    'mcp_servers.host_files.required': true,
    web_search: 'disabled',
  };
  const args = ['--ask-for-approval', 'never', 'exec', '--sandbox', 'danger-full-access', captureActivity ? '--json' : '--ephemeral',
    '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check', '--model', model];
  for (const [key, value] of Object.entries(configuration)) args.push('-c', `${key}=${JSON.stringify(value)}`);
  args.push('-');
  return args;
}

async function executeCodex({ binary, args, environment, runTimeoutMs, collector }) {
  // Full access here is inside the externally isolated, credential-free container.
  const child = spawn(binary, args, { env: environment, cwd: '/workspace/repository', stdio: ['pipe', 'pipe', 'pipe'] });
  const captured = { stdout: '', stderr: '' };
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    if (collector) collector.append(chunk);
    else captured.stdout = (captured.stdout + chunk).slice(-CAPTURE_CHARACTERS);
  });
  child.stderr.on('data', chunk => { captured.stderr = (captured.stderr + chunk).slice(-CAPTURE_CHARACTERS); });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, runTimeoutMs);
  const exit = await new Promise(resolve => {
    child.on('error', error => resolve({ startError: error }));
    child.on('close', (code, signal) => resolve({ code, signal }));
    child.stdin.on('error', () => {});
    child.stdin.end(task);
  }).finally(() => clearTimeout(timer));
  return { captured, exit, timedOut };
}

function finishActivity(collector, codexHome) {
  const { message, activity: parentActivity } = collector.finish();
  const rootThreadId = parentActivity.events.find(event => event.type === 'thread.started')?.threadId;
  const sessionActivity = collectThreadActivity(codexHome, rootThreadId);
  const activity = mergeThreadActivity(parentActivity, sessionActivity);
  try { rmSync(`${codexHome}/sessions`, { recursive: true, force: true }); }
  catch { activity.partial = true; }
  return { message, activity };
}

function describe(error) {
  return String(error?.code ?? error?.message ?? error).split('\n')[0].slice(0, 300);
}

function tail(text) {
  return redact(String(text ?? '')).split('\n').map(line => line.trimEnd()).filter(line => line.length).slice(-TAIL_LINES);
}

/** Output is shown to a person: remove the gateway token, anything shaped like a bearer token or key, and control characters. */
function redact(text) {
  return (token ? text.replaceAll(token, '[token removed]') : text)
    .replace(/Bearer\s+[A-Za-z0-9._~+\/=-]+/gi, 'Bearer [removed]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, '[key removed]')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '');
}
