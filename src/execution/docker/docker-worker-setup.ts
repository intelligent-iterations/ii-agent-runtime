import { retainWorkerNetwork } from './retained-worker-networks.js';
import { isIPv4 } from 'node:net';
import { readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { ProvisionedWorker } from './docker-worker-provisioning.js';
import { runTrustedProcess, type ProcessRunner } from '../host-process/trusted-process.js';

// Private, link-local (cloud metadata) and carrier-grade NAT ranges: setup reaches the internet, never the runner's neighbours.
const BLOCKED = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '169.254.0.0/16', '100.64.0.0/10', '127.0.0.0/8'];
const SETUP_LOG = '/workspace/user/agent-runtime-setup.log';
const MAX_SOURCE_BYTES = 512 * 1048576;

function verifyOwnership(worker: ProvisionedWorker): void {
  if (!/^[a-f0-9]{32}$/.test(worker.owner) || !/^[a-f0-9]{64}$/.test(worker.containerId) || realpathSync(worker.directory) !== worker.directory ||
    readFileSync(join(worker.directory, '.owner'), 'utf8') !== worker.owner) throw Error('Worker ownership mismatch');
}
function tools(worker: ProvisionedWorker, options: { process?: ProcessRunner; executablePath?: string }) {
  const execute = options.process ?? runTrustedProcess;
  const environment = { PATH: options.executablePath ?? '/usr/local/bin:/usr/bin:/bin', HOME: worker.directory };
  return (command: string, args: string[], extra: { timeoutMs?: number; input?: Buffer; signal?: AbortSignal } = {}) => execute({ command, args,
    cwd: worker.directory, env: environment, timeoutMs: extra.timeoutMs ?? 20000, maxOutputBytes: 65536,
    ...(extra.input ? { input: extra.input } : {}), ...(extra.signal ? { signal: extra.signal } : {}) });
}

/** Copies a supplied directory into the worker's tmpfs workspace as the worker user. The worker never sees a credential. */
export async function loadWorkerSource(worker: ProvisionedWorker, directory: string, options: { process?: ProcessRunner; executablePath?: string } = {}): Promise<void> {
  verifyOwnership(worker);
  const run = tools(worker, options);
  const archive = join(worker.directory, 'source.tar');
  try {
    await run('tar', ['-C', directory, '-cf', archive, '.'], { timeoutMs: 120000 });
    if (statSync(archive).size > MAX_SOURCE_BYTES) throw Error('Repository too large to load');
    await run('docker', ['exec', '--user', '10001:10001', worker.containerId, 'mkdir', '-p', '/workspace/repository', '/workspace/user']);
    await run('docker', ['exec', '--interactive', '--user', '10001:10001', worker.containerId, 'tar', '-x', '--no-same-owner', '-C', '/workspace/repository'],
      { timeoutMs: 120000, input: readFileSync(archive) });
  } finally { rmSync(archive, { force: true }); }
}

export interface SetupResult { exitCode: number; seconds: number; timedOut: boolean }

interface WorkerSetupOptions {
  timeoutMs: number;
  process?: ProcessRunner;
  executablePath?: string;
  signal?: AbortSignal;
}

type HostTools = ReturnType<typeof tools>;
interface SetupRule { executable: string; chain: string; rule: string[] }
interface SetupNetwork {
  worker: ProvisionedWorker;
  run: HostTools;
  name: string;
  bridge: string;
  installed: SetupRule[];
  networkId?: string;
  joined: boolean;
}

/** Install dependencies on a temporary, guarded bridge before the worker receives credentials. */
export async function runWorkerSetup(worker: ProvisionedWorker, commands: string[],
  options: WorkerSetupOptions): Promise<SetupResult> {
  verifyOwnership(worker);
  if (!commands.length || commands.some(command => !command || /[\0\r\n]/.test(command))) throw Error('Invalid setup commands');
  const network = prepareSetupNetwork(worker, tools(worker, options));
  const started = Date.now();
  let setupResult: SetupResult;
  let cleaned: boolean;
  try {
    await connectSetupNetwork(network);
    setupResult = await invokeSetup(network, commands, { options, started });
  } finally {
    cleaned = await sealSetup(network);
  }
  if (!cleaned) throw Error('Setup network cleanup unconfirmed');
  return setupResult;
}

function prepareSetupNetwork(worker: ProvisionedWorker, run: HostTools): SetupNetwork {
  const bridge = `afs-${worker.owner.slice(0, 11)}`;
  retainWorkerNetwork(worker.directory, { owner: worker.owner, purpose: 'setup', bridge });
  return { worker, run, name: `agent-runtime-setup-${worker.owner}`, bridge, installed: [], joined: false };
}

async function connectSetupNetwork(network: SetupNetwork): Promise<void> {
  const { worker, run, bridge, name } = network;
  const id = (await run('docker', ['network', 'create', '--driver', 'bridge', '--label', `agent-runtime.owner=${worker.owner}`,
    '--opt', `com.docker.network.bridge.name=${bridge}`, name])).trim();
  network.networkId = id;
  const [inspection] = JSON.parse(await run('docker', ['network', 'inspect', id])) as Array<Record<string, any>>;
  if (!matchesNetworkId(inspection, id, worker.owner) || !isSetupBridge(inspection, bridge))
    throw Error('Setup network verification failed');
  await setupFirewall(network);
  await run('docker', ['network', 'disconnect', 'none', worker.containerId]);
  network.joined = true;
  await run('docker', ['network', 'connect', id, worker.containerId]);
}

function matchesNetworkId(inspection: Record<string, any> | undefined, id: string, owner: string): inspection is Record<string, any> {
  return /^[a-f0-9]{64}$/.test(id) && inspection?.Id === id && inspection.Labels?.['agent-runtime.owner'] === owner;
}

function isSetupBridge(inspection: Record<string, any>, bridge: string): boolean {
  return inspection.Internal === false && inspection.EnableIPv6 === false
    && inspection.Options?.['com.docker.network.bridge.name'] === bridge && isIPv4(String(inspection.IPAM?.Config?.[0]?.Gateway))
    && Object.keys(inspection.Containers ?? {}).length === 0;
}

async function setupFirewall(network: SetupNetwork): Promise<void> {
  const deny = ['-i', network.bridge, '-j', 'DROP'];
  await installRule(network, { executable: 'iptables', chain: 'INPUT', rule: deny });
  for (const range of BLOCKED) {
    await installRule(network, { executable: 'iptables', chain: 'DOCKER-USER', rule: ['-i', network.bridge, '-d', range, '-j', 'DROP'] });
  }
  for (const chain of ['INPUT', 'FORWARD']) await installRule(network, { executable: 'ip6tables', chain, rule: deny });
}

async function installRule({ worker, installed, run }: SetupNetwork, { executable, chain, rule }: SetupRule): Promise<void> {
  const args = [...rule, '-m', 'comment', '--comment', `agent-runtime-setup:${worker.owner}`];
  installed.push({ executable, chain, rule: args });
  await run('sudo', ['--non-interactive', executable, '-w', '10', '-I', chain, '1', ...args]);
  await run('sudo', ['--non-interactive', executable, '-w', '10', '-C', chain, ...args]);
}

async function invokeSetup({ worker, run }: SetupNetwork, commands: string[],
  { options, started }: { options: WorkerSetupOptions; started: number }): Promise<SetupResult> {
  const script = `mkdir -p /workspace/user /workspace/tmp && (set -e\n${commands.join('\n')}\n) > ${SETUP_LOG} 2>&1; echo "$?"`;
  const seconds = () => Math.round((Date.now() - started) / 1_000);
  try {
    const output = await run('docker', ['exec', '--user', '10001:10001', '--workdir', '/workspace/repository',
      '--env', 'HOME=/workspace/user', '--env', 'TMPDIR=/workspace/tmp', '--env', 'CI=true',
      '--env', 'PATH=/usr/local/bin:/usr/bin:/bin', worker.containerId, 'sh', '-c', script],
      { timeoutMs: options.timeoutMs, ...(options.signal ? { signal: options.signal } : {}) });
    const exitCode = Number(output.trim());
    return { exitCode: Number.isSafeInteger(exitCode) ? exitCode : -1, seconds: seconds(), timedOut: false };
  } catch {
    return { exitCode: -1, seconds: seconds(), timedOut: true };
  }
}

async function sealSetup(network: SetupNetwork): Promise<boolean> {
  // Detach and stop setup processes before removing the bridge and its rules.
  const { run, networkId, installed } = network;
  let cleaned = true;
  const failed = () => { cleaned = false; };
  await stopSetupProcesses(network).catch(failed);
  for (const { executable, chain, rule } of [...installed].reverse()) {
    try { await run('sudo', ['--non-interactive', executable, '-w', '10', '-D', chain, ...rule]); }
    catch { failed(); }
  }
  if (networkId) await run('docker', ['network', 'rm', networkId]).catch(failed);
  return cleaned;
}

async function stopSetupProcesses(network: SetupNetwork): Promise<void> {
  const { run, worker, networkId } = network;
  if (network.joined && networkId) await run('docker', ['network', 'disconnect', '--force', networkId, worker.containerId]);
  network.joined = false;
  await run('docker', ['exec', '--user', '10001:10001', worker.containerId, 'sh', '-c',
    'for p in $(ps -o pid= -u 10001); do [ "$p" = 1 ] || [ "$p" = "$$" ] || kill -9 "$p" 2>/dev/null; done; true']);
  const remaining = await run('docker', ['exec', '--user', '10001:10001', worker.containerId, 'ps', '-o', 'pid=,stat=,comm=']);
  if (remaining.split('\n').some(setupProcess)) throw Error('Setup processes survived');
}

function setupProcess(line: string): boolean {
  const [pid, state, command] = line.trim().split(/\s+/);
  return !!pid && pid !== '1' && !state?.startsWith('Z') && command !== 'ps';
}
