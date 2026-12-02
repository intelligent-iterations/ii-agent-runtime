import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer, isIPv4 } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { runTrustedProcess } from '../host-process/trusted-process.js';
import type { OpenShellHost } from '../openshell/openshell-target.js';
import { gatewayConfiguration } from './openshell-gateway-config.js';

interface HostDirectories { root: string; config: string; tls: string; state: string }
type HostCommand = (command: string, args: string[], timeoutMs?: number) => Promise<string>;

const version = '0.1.2';

/** Infrastructure for one executor session. Workload credentials stay on the initiating host. */
export async function openOpenShellHost(hostParentDirectory: string, executablePath: string, signal: AbortSignal): Promise<{
  host: OpenShellHost; close(): Promise<void>;
}> {
  const directories = hostDirectories(hostParentDirectory);
  const environment = hostEnvironment(directories, executablePath);
  const run: HostCommand = (command, args, timeoutMs = 10_000) => runTrustedProcess({ command, args,
    cwd: directories.root, env: environment, signal, timeoutMs, maxOutputBytes: 1_048_576 });
  const gateway = await configureGateway(directories, run);
  if (signal.aborted) throw Error('OpenShell host bootstrap canceled');
  const child = spawn('openshell-gateway', ['--config', gateway.path], { cwd: directories.root, env: environment, stdio: 'ignore' });
  const lifecycle = gatewayLifecycle(child, signal);
  try {
    if (signal.aborted) throw Error('OpenShell host bootstrap canceled');
    installClientCertificates(directories);
    await run('openshell', ['gateway', 'add', gateway.endpoint, '--local', '--name', 'remote']);
    await waitForGateway({ run, signal, exited: lifecycle.exited });
    await run('openshell', ['settings', 'set', '--global', '--key', 'agent_policy_proposals_enabled', '--value', 'false', '--yes']);
    return { host: { gatewayAddress: gateway.address, configDirectory: directories.config }, close: lifecycle.close };
  } catch (error) {
    await lifecycle.close();
    throw error;
  }
}

function hostDirectories(hostParentDirectory: string): HostDirectories {
  const root = join(hostParentDirectory, 'openshell');
  mkdirSync(root, { mode: 0o700 });
  const configDirectory = join(root, 'config');
  const state = join(root, 'state');
  mkdirSync(configDirectory, { mode: 0o700 });
  mkdirSync(state, { mode: 0o700 });
  return { root, config: configDirectory, state, tls: join(root, 'tls') };
}

function hostEnvironment({ root, config, state }: HostDirectories, executablePath: string): Record<string, string> {
  return { PATH: executablePath, HOME: root, XDG_CONFIG_HOME: config, XDG_STATE_HOME: state,
    OPENSHELL_TELEMETRY_ENABLED: 'false', OPENSHELL_COLOR: 'never' };
}

async function configureGateway({ root, tls }: HostDirectories, run: HostCommand) {
  const address = await reachableAddress(run);
  const port = await availablePort(address);
  const name = 'ii-' + randomBytes(8).toString('hex');
  const endpoint = `https://${address}:${port}`;
  await run('openshell-gateway', ['generate-certs', '--output-dir', tls, '--server-san', address, '--server-san', 'host.openshell.internal']);
  const path = join(root, 'gateway.toml');
  writeFileSync(path, gatewayConfiguration({ name, address, port, tls, endpoint }), { mode: 0o600, flag: 'wx' });
  await run('openshell-gateway', ['config', 'preflight', '--path', path]);
  return { address, endpoint, path };
}

async function reachableAddress(run: HostCommand): Promise<string> {
  const route = JSON.parse(await run('ip', ['-j', 'route', 'get', '1.1.1.1']));
  const address: unknown = route[0]?.prefsrc;
  if (typeof address !== 'string' || !isIPv4(address) || /^(127|169\.254|0)\./.test(address))
    throw Error('OpenShell host has no reachable IPv4 address');
  return address;
}

async function availablePort(address: string): Promise<number> {
  const listener = createServer();
  await new Promise<void>((resolve, reject) => { listener.once('error', reject); listener.listen(0, address, resolve); });
  const { port } = listener.address() as { port: number };
  await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
  return port;
}

function gatewayLifecycle(child: ChildProcess, signal: AbortSignal) {
  let exited = false;
  const stopped = new Promise<void>(resolve => {
    const finished = () => { exited = true; resolve(); };
    child.once('error', finished);
    child.once('close', finished);
  });
  let closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => {
    signal.removeEventListener('abort', abort);
    if (!exited) child.kill('SIGTERM');
    const timer = setTimeout(() => { if (!exited) child.kill('SIGKILL'); }, 5_000);
    try { await stopped; } finally { clearTimeout(timer); }
  })();
  const abort = () => { void close(); };
  signal.addEventListener('abort', abort, { once: true });
  return { close, exited: () => exited };
}

function installClientCertificates({ config, tls }: HostDirectories): void {
  const client = join(config, 'openshell/gateways/remote/mtls');
  mkdirSync(client, { recursive: true, mode: 0o700 });
  for (const [source, destination] of [['ca.crt', 'ca.crt'], ['client/tls.crt', 'tls.crt'], ['client/tls.key', 'tls.key']] as const) {
    copyFileSync(join(tls, source), join(client, destination));
  }
}

async function waitForGateway({ run, signal, exited }: { run: HostCommand; signal: AbortSignal; exited(): boolean }): Promise<void> {
  for (let attempt = 0; attempt < 30; attempt++) {
    if (exited() || signal.aborted) throw Error('OpenShell host bootstrap interrupted');
    if (await gatewayReady(run)) return;
    await delay(500, undefined, { signal });
  }
  throw Error('OpenShell gateway readiness timed out');
}

async function gatewayReady(run: HostCommand): Promise<boolean> {
  try {
    const status = JSON.parse(await run('openshell', ['status', '--output', 'json'], 1_000));
    return status.status === 'connected' && status.version === version;
  } catch {
    return false;
  }
}
