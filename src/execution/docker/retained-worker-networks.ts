import { canonicalJson } from '../../configuration/runtime-configuration.js';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readOwnedJson } from './docker-retained-state.js';

/** Written before a host-side network mutation; a guest cannot alter this journal. */
export function retainWorkerNetwork(directory: string, networkRecord: {
  owner: string; purpose: 'setup' | 'isolation'; bridge: string; networkId?: string;
}): void {
  if (!/^[a-f0-9]{32}$/.test(networkRecord.owner) || (networkRecord.purpose === 'setup' ? networkRecord.bridge !== `afs-${networkRecord.owner.slice(0, 11)}` :
      !/^[a-f0-9]{64}$/.test(networkRecord.networkId ?? '') || networkRecord.bridge !== `br-${networkRecord.networkId!.slice(0, 12)}`)) throw Error('Invalid worker network journal');
  const name = `network-${networkRecord.purpose}.json`;
  try { writeFileSync(join(directory, name), JSON.stringify(networkRecord), { mode: 0o600, flag: 'wx' }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    if (canonicalJson(readOwnedJson(directory, name)) !== canonicalJson(networkRecord)) throw Error('Worker network journal conflict');
  }
}

function tokens(line: string): string[] {
  return (line.match(/"(?:[^"\\]|\\.)*"|\S+/g) ?? []).map(value => value.startsWith('"') ? JSON.parse(value) as string : value);
}

interface NetworkCleanup {
  directory: string;
  owner: string;
  run(command: string, args: string[]): Promise<string>;
}

const firewallChains = [['iptables', 'INPUT'], ['iptables', 'DOCKER-USER'], ['ip6tables', 'INPUT'], ['ip6tables', 'FORWARD']] as const;

/** Called only after the worker is absent. */
export async function reconcileWorkerNetworks(cleanupOptions: NetworkCleanup): Promise<void> {
  const bindings = retainedBindings(cleanupOptions);
  if (!bindings.size) return;
  if (bindings.has(`agent-runtime-setup:${cleanupOptions.owner}`)) await removeSetupNetworks(cleanupOptions);
  for (const [program, chain] of firewallChains) await removeOwnedRules({ program, chain }, bindings, cleanupOptions);
}

function retainedBindings({ directory, owner }: NetworkCleanup): Map<string, string> {
  const bindings = new Map<string, string>();
  for (const purpose of ['setup', 'isolation'] as const) {
    const name = `network-${purpose}.json`;
    if (!existsSync(join(directory, name))) continue;
    const value = readOwnedJson(directory, name);
    const bridge = retainedBridge(value, owner, purpose);
    bindings.set(purpose === 'setup' ? `agent-runtime-setup:${owner}` : `agent-runtime:${owner}`, bridge);
  }
  return bindings;
}

function retainedBridge(networkRecord: any, owner: string, purpose: 'setup' | 'isolation'): string {
  const bridge = purpose === 'setup' ? `afs-${owner.slice(0, 11)}` : `br-${String(networkRecord.networkId).slice(0, 12)}`;
  if (networkRecord.owner !== owner || networkRecord.purpose !== purpose || networkRecord.bridge !== bridge
      || (purpose === 'isolation' && !/^[a-f0-9]{64}$/.test(networkRecord.networkId)))
    throw Error('Retained network ownership changed');
  return bridge;
}

async function removeSetupNetworks(cleanupOptions: NetworkCleanup): Promise<void> {
  const owner = cleanupOptions.owner;
  const output = await cleanupOptions.run('docker', ['network', 'ls', '--quiet', '--filter', `label=agent-runtime.owner=${owner}`]);
  for (const id of output.split('\n').map(value => value.trim()).filter(Boolean)) {
    if (!/^[a-f0-9]{64}$/.test(id)) throw Error('Retained setup network identity unconfirmed');
    const values = JSON.parse(await cleanupOptions.run('docker', ['network', 'inspect', id]));
    if (values.length !== 1 || !ownedSetupBridge(values[0], { owner, id })) throw Error('Retained setup network ownership changed');
    await cleanupOptions.run('docker', ['network', 'rm', id]);
  }
}

function ownedSetupBridge(network: any, { owner, id }: { owner: string; id: string }): boolean {
  return network?.Id === id && network.Labels?.['agent-runtime.owner'] === owner
    && network.Name === `agent-runtime-setup-${owner}` && network.Driver === 'bridge'
    && network.Options?.['com.docker.network.bridge.name'] === `afs-${owner.slice(0, 11)}`
    && Object.keys(network.Containers ?? {}).length === 0;
}

async function removeOwnedRules({ program, chain }: { program: string; chain: string }, bindings: Map<string, string>,
  cleanupOptions: NetworkCleanup): Promise<void> {
  const args = ['--non-interactive', program, '-w', '10'];
  const list = () => cleanupOptions.run('sudo', [...args, '-S', chain]);
  for (const rule of ownedRules(await list(), chain, bindings)) await cleanupOptions.run('sudo', [...args, '-D', chain, ...rule]);
  if (ownedRules(await list(), chain, bindings).length) throw Error('Retained firewall cleanup unconfirmed');
}

function ownedRules(output: string, chain: string, bindings: Map<string, string>): string[][] {
  const rules: string[][] = [];
  for (const line of output.split('\n')) {
    const parts = tokens(line);
    const comment = parts.indexOf('--comment');
    const tag = parts[comment + 1];
    if (comment < 0 || !tag || !bindings.has(tag)) continue;
    const input = parts.indexOf('-i');
    if (parts[0] !== '-A' || parts[1] !== chain || input < 0 || parts[input + 1] !== bindings.get(tag))
      throw Error('Retained firewall ownership changed');
    rules.push(parts.slice(2));
  }
  return rules;
}
