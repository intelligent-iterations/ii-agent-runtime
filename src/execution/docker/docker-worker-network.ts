import { retainWorkerNetwork } from './retained-worker-networks.js';
import { isIPv4 } from 'node:net';
import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import type { ProvisionedWorker } from './docker-worker-provisioning.js';
import { runTrustedProcess, type ProcessRunner } from '../host-process/trusted-process.js';

interface WorkerNetworkOptions { process?: ProcessRunner; executablePath?: string }
interface PrivateNetwork { address: string; bridge: string }
type HostCommand = (command: string, args: string[]) => Promise<string>;
interface FirewallRule { executable: string; chain: string; specification: string[] }

/** Install deny rules before joining a worker to its private bridge. */
export async function isolateWorkerNetwork(worker: ProvisionedWorker, networkOptions: WorkerNetworkOptions) {
  assertWorkerOwnership(worker);
  const run = networkCommand(worker.directory, networkOptions);
  const network = await inspectPrivateNetwork(worker, run);
  retainWorkerNetwork(worker.directory, { owner: worker.owner, purpose: 'isolation', bridge: network.bridge, networkId: worker.networkId });
  const isolation = new WorkerIsolation(worker, network, run);
  await isolation.denyTraffic();
  return {
    address: network.address,
    connect: (port: number) => isolation.connect(port),
    close: () => isolation.close(),
  };
}

function assertWorkerOwnership(worker: ProvisionedWorker): void {
  if (!/^[a-f0-9]{32}$/.test(worker.owner) || !/^[a-f0-9]{64}$/.test(worker.networkId) ||
      !/^[a-f0-9]{64}$/.test(worker.containerId) || realpathSync(worker.directory) !== worker.directory ||
      readFileSync(join(worker.directory, '.owner'), 'utf8') !== worker.owner) throw Error('Worker ownership mismatch');
}

function networkCommand(directory: string, networkOptions: WorkerNetworkOptions): HostCommand {
  const execute = networkOptions.process ?? runTrustedProcess;
  const environment = { PATH: networkOptions.executablePath ?? '/usr/local/bin:/usr/bin:/bin', HOME: directory };
  return (command, args) => execute({ command, args, cwd: directory, env: environment, timeoutMs: 20_000, maxOutputBytes: 65_536 });
}

async function inspectPrivateNetwork(worker: ProvisionedWorker, run: HostCommand): Promise<PrivateNetwork> {
  const inspection = JSON.parse(await run('docker', ['network', 'inspect', worker.networkId])) as Array<Record<string, any>>;
  const network = inspection[0];
  const address = network?.IPAM?.Config?.[0]?.Gateway;
  const bridge = `br-${worker.networkId.slice(0, 12)}`;
  if (inspection.length !== 1 || !matchesPrivateBridge(network, worker, bridge) || typeof address !== 'string' || !isIPv4(address))
    throw Error('Private worker network verification failed');
  return { address, bridge };
}

function matchesPrivateBridge(network: Record<string, any> | undefined, worker: ProvisionedWorker, bridge: string): boolean {
  if (network?.Id !== worker.networkId || network.Labels?.['agent-runtime.owner'] !== worker.owner) return false;
  if (!isPrivateBridge(network)) return false;
  const bridgeName = network.Options?.['com.docker.network.bridge.name'];
  return (!bridgeName || bridgeName === bridge) && Object.keys(network.Containers ?? {}).length === 0;
}

function isPrivateBridge(network: Record<string, any>): boolean {
  return network.Internal === true && network.EnableIPv6 === false && network.Driver === 'bridge';
}

async function inspectAttachments(worker: ProvisionedWorker, run: HostCommand): Promise<Record<string, { NetworkID?: string }>> {
  const values = JSON.parse(await run('docker', ['inspect', worker.containerId])) as Array<Record<string, any>>;
  if (values.length !== 1 || values[0]?.Id !== worker.containerId) throw Error('Worker network attachment mismatch');
  return values[0].NetworkSettings?.Networks ?? {};
}

class WorkerIsolation {
  private readonly installed: FirewallRule[] = [];
  private joined = false;
  private closed = false;

  constructor(private readonly worker: ProvisionedWorker, private readonly network: PrivateNetwork, private readonly run: HostCommand) {}

  async denyTraffic(): Promise<void> {
    const deny = ['-i', this.network.bridge, '-j', 'DROP'];
    try {
      for (const [program, forwarding] of [['iptables', 'DOCKER-USER'], ['ip6tables', 'FORWARD']] as const) {
        await this.installRule(program, 'INPUT', deny);
        await this.installRule(program, forwarding, deny);
      }
    } catch {
      await this.close();
      throw Error('Worker firewall setup failed');
    }
  }

  async connect(port: number): Promise<void> {
    if (this.joined || this.closed || !Number.isSafeInteger(port) || port < 1 || port > 65_535)
      throw Error('Invalid worker connection');
    const { bridge, address } = this.network;
    await this.installRule('iptables', 'INPUT', ['-i', bridge, '-d', address, '-p', 'tcp', '--dport', String(port), '-j', 'ACCEPT']);
    await this.attachWorker();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    // Disconnect before removing any denies.
    if (this.joined) {
      await this.run('docker', ['network', 'disconnect', '--force', this.worker.networkId, this.worker.containerId]);
      this.joined = false;
    }
    await this.removeRules();
    this.closed = true;
  }

  private async attachWorker(): Promise<void> {
    const { worker, run } = this;
    const attached = Object.keys(await inspectAttachments(worker, run));
    if (attached.some(name => name !== 'none')) throw Error('Worker network attachment mismatch');
    // Dependency setup may already have detached the worker from none.
    if (attached.includes('none')) await run('docker', ['network', 'disconnect', 'none', worker.containerId]);
    this.joined = true;
    await run('docker', ['network', 'connect', worker.networkId, worker.containerId]);
    const networks = Object.values(await inspectAttachments(worker, run));
    if (networks.length !== 1 || networks[0]?.NetworkID !== worker.networkId) throw Error('Worker network attachment mismatch');
  }

  private async installRule(executable: string, chain: string, specification: string[]): Promise<void> {
    const args = [...specification, '-m', 'comment', '--comment', `agent-runtime:${this.worker.owner}`];
    // Track before execution because a killed client may still have installed the rule.
    this.installed.push({ executable, chain, specification: args });
    await this.run('sudo', ['--non-interactive', executable, '-w', '10', '-I', chain, '1', ...args]);
    await this.run('sudo', ['--non-interactive', executable, '-w', '10', '-C', chain, ...args]);
  }

  private async removeRules(): Promise<void> {
    let failed = false;
    for (const entry of [...this.installed].reverse()) {
      try {
        await this.run('sudo', ['--non-interactive', entry.executable, '-w', '10', '-D', entry.chain, ...entry.specification]);
        this.installed.splice(this.installed.indexOf(entry), 1);
      } catch { failed = true; }
    }
    if (failed) throw Error('Worker firewall cleanup unconfirmed');
  }
}
