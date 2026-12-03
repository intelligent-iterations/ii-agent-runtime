// Runs the Codex CLI inside the worker. The worker holds only the gateway address and a short-lived gateway token:
// Codex reaches the model through the gateway's /v1 endpoint and the tool through worker/mcp.mjs. Never put a model key here.
//
// Output contract with the host: on success this prints Codex's final message and nothing else. When Codex cannot start,
// exits non-zero or runs out of time, it prints a first line starting with "  !" that says why, then the tail of Codex's
// stderr and stdout, and still exits 0 (a failing exit would make the runtime discard all output). The host fails the run.
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';

const TAIL_LINES = 30;
const CAPTURE_CHARACTERS = 262_144;

let raw = '';
for await (const chunk of process.stdin) { raw += chunk; if (raw.length > 65_536) throw Error('Input too large'); }
const { endpoint, token, version, model, task, timeoutMs } = JSON.parse(raw);

const outcome = await runCodex().catch(error => ({ problem: `The Codex launcher failed: ${describe(error)}` }));
if (outcome.problem) {
  console.log(`  ! ${redact(outcome.problem)}`);
  for (const [label, text] of [['stderr', outcome.stderr], ['stdout', outcome.stdout]]) {
    const lines = tail(text);
    if (lines.length) console.log(`  ${label}, last ${lines.length} lines:\n${lines.map(line => `    ${line}`).join('\n')}`);
  }
} else {
  // The message cannot begin with the failure marker, so the host can tell the two outputs apart.
  process.stdout.write(outcome.message.trimStart());
}

async function runCodex() {
  const home = '/workspace/user/codex-starter';
  mkdirSync(`${home}/codex`, { recursive: true });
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
  const args = ['--ask-for-approval', 'never', 'exec', '--sandbox', 'danger-full-access', '--ephemeral', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check', '--model', model];
  for (const [key, value] of Object.entries(configuration)) args.push('-c', `${key}=${JSON.stringify(value)}`);
  args.push('-');

  // Full access here is inside the externally isolated, credential-free container.
  const child = spawn(binary, args, { env: environment, cwd: '/workspace/repository', stdio: ['pipe', 'pipe', 'pipe'] });
  const captured = { stdout: '', stderr: '' };
  for (const name of ['stdout', 'stderr']) child[name].on('data', chunk => { captured[name] = (captured[name] + chunk).slice(-CAPTURE_CHARACTERS); });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs ?? 300_000);
  const ended = await new Promise(resolve => {
    child.on('error', error => resolve({ startError: error }));
    child.on('close', (code, signal) => resolve({ code, signal }));
    child.stdin.on('error', () => {});
    child.stdin.end(task);
  }).finally(() => clearTimeout(timer));

  if (ended.startError) return { problem: `Codex did not start: ${describe(ended.startError)}`, ...captured };
  if (timedOut) return { problem: `Codex did not finish within ${Math.round((timeoutMs ?? 300_000) / 1_000)} seconds`, ...captured };
  if (ended.code !== 0) return { problem: ended.signal ? `Codex was stopped by ${ended.signal}` : `Codex exited with code ${ended.code}`, ...captured };
  return { message: captured.stdout };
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
