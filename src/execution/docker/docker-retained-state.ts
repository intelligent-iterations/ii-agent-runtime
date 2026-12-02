import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync, writeFileSync, type Stats } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalJson, digest } from '../../configuration/runtime-configuration.js';
import { validateWorkerResources } from '../worker-resources.js';
import type { WorkerResources } from '../execution-target.js';
import type { ProcessRunner } from '../host-process/trusted-process.js';

export interface DockerTargetReference {
  schemaVersion: 1;
  backend: 'docker-tofu';
  owner: string;
  daemonId: string;
  implementationDigest: string;
  resources: WorkerResources;
  namespacePolicyImage: string | null;
  workspaceHelperImage: string | null;
}
export interface DockerTargetCheckpoint {
  phase: 'preparing' | 'provisioning' | 'cleaned';
  reference: DockerTargetReference;
}

/** Refuse to reinterpret retained state through another provider implementation. */
export function dockerImplementationDigest(): string {
  const extension = import.meta.url.endsWith('.ts') ? '.ts' : '.js';
  const files: Record<string, string> = {};
  for (const name of [
    'retained-worker-networks', 'docker-worker-provisioning', 'docker-worker-inspection', 'namespace-policy', 'docker-disk-workspace',
    'docker-worker-network', 'docker-worker-setup', 'docker-tofu-target', 'docker-retained-state', 'docker-target-recovery',
  ]) {
    files[name] = digest(readFileSync(new URL('./' + name + extension, import.meta.url)));
  }
  for (const name of ['docker-worker', 'docker-workspace']) {
    for (const file of ['main.tf', '.terraform.lock.hcl']) files[name + '/' + file] =
      digest(readFileSync(new URL('../../../modules/' + name + '/' + file, import.meta.url)));
  }
  return digest(canonicalJson(files));
}

export function privateDirectory(directory: string, owner?: string): void {
  const stat = lstatSync(directory);
  if (realpathSync(directory) !== directory || !stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) throw Error('Unsafe retained worker directory');
  if (owner !== undefined) verifyOwnerMarker(directory, owner);
}

function verifyOwnerMarker(directory: string, owner: string): void {
  const marker = join(directory, '.owner');
  const stat = lstatSync(marker);
  if (!isOwnedFile(stat) || (stat.mode & 0o077) || stat.size > 64 || readFileSync(marker, 'utf8') !== owner)
    throw Error('Retained worker ownership changed');
}

function isOwnedFile(stat: Stats): boolean {
  return stat.isFile() && !stat.isSymbolicLink() && stat.uid === process.getuid?.() && stat.nlink === 1;
}

export async function dockerDaemonIdentity(execute: ProcessRunner, options: { directory: string; executablePath: string; signal?: AbortSignal; timeoutMs?: number }): Promise<string> {
  const timeoutMs = Math.min(10000, options.timeoutMs ?? 10000);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw Error('Docker identity deadline expired');
  const output = await execute({ command: 'docker', args: ['info', '--format', '{{json .ID}}'], cwd: options.directory,
    env: { PATH: options.executablePath, HOME: options.directory }, timeoutMs, maxOutputBytes: 4096,
    ...(options.signal ? { signal: options.signal } : {}) });
  const id: unknown = JSON.parse(output);
  if (typeof id !== 'string' || !/^[A-Za-z0-9:-]{8,256}$/.test(id)) throw Error('Docker daemon identity unconfirmed');
  return id;
}

export function validateDockerReference(reference: DockerTargetReference, expected: {
  configurationDigest: string; namespacePolicyImage?: string; workspaceHelperImage?: string;
}): DockerTargetReference {
  const snapshot = JSON.parse(canonicalJson(reference)) as DockerTargetReference;
  if (!hasReferenceShape(snapshot) || !matchesReferenceBinding(snapshot, expected)) throw Error('Retained worker binding mismatch');
  snapshot.resources = validateWorkerResources(snapshot.resources);
  return snapshot;
}

function hasReferenceShape(reference: DockerTargetReference): boolean {
  const fields = Object.keys(reference).sort().join(',');
  return fields === 'backend,daemonId,implementationDigest,namespacePolicyImage,owner,resources,schemaVersion,workspaceHelperImage'
    && reference.schemaVersion === 1 && reference.backend === 'docker-tofu' && /^[a-f0-9]{32}$/.test(reference.owner)
    && /^[A-Za-z0-9:-]{8,256}$/.test(reference.daemonId);
}

function matchesReferenceBinding(reference: DockerTargetReference, expected: {
  configurationDigest: string; namespacePolicyImage?: string; workspaceHelperImage?: string;
}): boolean {
  return reference.implementationDigest === dockerImplementationDigest()
    && reference.namespacePolicyImage === (expected.namespacePolicyImage ?? null)
    && reference.workspaceHelperImage === (expected.workspaceHelperImage ?? null)
    && reference.resources.configurationDigest === expected.configurationDigest;
}

/** Pins the exact IaC before any retained state is allowed to drive teardown. */
export function verifyRetainedModule(directory: string, moduleName: 'docker-worker' | 'docker-workspace', owner: string): void {
  privateDirectory(directory, owner);
  const module = fileURLToPath(new URL('../../../modules/' + moduleName + '/', import.meta.url));
  for (const file of ['main.tf', '.terraform.lock.hcl']) {
    const target = join(directory, file), stat = lstatSync(target);
    if (!isOwnedFile(stat) || (stat.mode & 0o022) || stat.size > 1_048_576 ||
        !readFileSync(target).equals(readFileSync(join(module, file)))) throw Error('Retained infrastructure module changed');
  }
}

type DockerResourceType = 'docker_container' | 'docker_network' | 'docker_volume';
type DockerStateType = DockerResourceType | 'docker_image';

interface AttestationOptions {
  directory: string; owner: string; module: 'docker-worker' | 'docker-workspace'; configurationDigest?: string;
  run(args: string[]): Promise<string>;
}

interface RetainedDockerResource {
  type: DockerStateType;
  name: string;
  mode: unknown;
  module?: unknown;
  instances: { deposed?: unknown; attributes?: { id?: unknown; keep_locally?: unknown } }[];
  provider: string;
}

const retainedAddresses = {
  'docker-worker': new Set(['docker_image.agent', 'docker_container.agent', 'docker_network.agent', 'docker_volume.workspace']),
  'docker-workspace': new Set(['docker_volume.backing']),
};
const listCommand: Record<DockerResourceType, string[]> = {
  docker_container: ['ps', '--all', '--no-trunc', '--format', '{{.ID}}'],
  docker_network: ['network', 'ls', '--no-trunc', '--format', '{{.ID}}'],
  docker_volume: ['volume', 'ls', '--quiet'],
};
const inspectCommand: Record<DockerResourceType, string[]> = {
  docker_container: ['inspect'],
  docker_network: ['network', 'inspect'],
  docker_volume: ['volume', 'inspect'],
};

/** A retained plan may delete only the exact resources still owned by this run. */
export async function attestRetainedResources(attestationOptions: AttestationOptions): Promise<void> {
  const resources = readProviderState(attestationOptions.directory);
  const ids = listedResources(args => attestationOptions.run(args));
  for (const resource of resources) {
    assertResourceScope(resource, retainedAddresses[attestationOptions.module]);
    await attestResourceInstances(resource, attestationOptions, ids);
  }
}

function readProviderState(directory: string): RetainedDockerResource[] {
  const path = join(directory, 'terraform.tfstate');
  try {
    const stat = lstatSync(path);
    if (!isOwnedFile(stat) || (stat.mode & 0o022) || stat.size > 1_048_576) throw Error('Unsafe retained provider state');
    const state = parseProviderState(readFileSync(path, 'utf8'));
    if (state.version !== 4 || !Array.isArray(state.resources)) throw Error('Invalid retained provider state');
    return state.resources;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

function parseProviderState(text: string): { version?: unknown; resources?: unknown } {
  try { return JSON.parse(text); }
  catch { throw Error('Invalid retained provider state'); }
}

function assertResourceScope(resource: RetainedDockerResource, allowed: Set<string>): void {
  const address = `${resource.type}.${resource.name}`;
  if (!allowed.has(address) || resource.mode !== 'managed' || resource.module !== undefined || !Array.isArray(resource.instances) ||
      !/^provider\["registry\.(?:opentofu\.org|terraform\.io)\/kreuzwerker\/docker"\]$/.test(resource.provider))
    throw Error('Retained resource scope changed');
}

function listedResources(run: AttestationOptions['run']): (type: DockerResourceType) => Promise<Set<string>> {
  const loaded = new Map<DockerResourceType, Set<string>>();
  return async type => {
    const existing = loaded.get(type);
    if (existing) return existing;
    const output = await run([...listCommand[type]]);
    const ids = new Set(output.split('\n').map(value => value.trim()).filter(Boolean));
    loaded.set(type, ids);
    return ids;
  };
}

async function attestResourceInstances(resource: RetainedDockerResource, attestationOptions: AttestationOptions,
  list: ReturnType<typeof listedResources>): Promise<void> {
  for (const instance of resource.instances) {
    if (instance.deposed !== undefined) throw Error('Retained resource replacement is unconfirmed');
    if (resource.type === 'docker_image') {
      // The byte-verified module explicitly keeps the shared image cache.
      if (instance.attributes?.keep_locally !== true) throw Error('Shared image retention changed');
      continue;
    }
    const name = retainedResourceName(resource, attestationOptions.owner);
    const id = instance.attributes?.id;
    if (!validResourceId(resource.type, id, name)) throw Error('Retained resource identity changed');
    if ((await list(resource.type)).has(id)) await assertLiveOwnership({ type: resource.type, id, name }, attestationOptions);
  }
}

function retainedResourceName({ type, name }: RetainedDockerResource, owner: string): string {
  if (type !== 'docker_volume') return `agent-runtime-${owner}`;
  const kind = name === 'backing' ? 'disk' : 'workspace';
  return `agent-runtime-${kind}-${owner}`;
}

function validResourceId(type: DockerResourceType, id: unknown, expectedName: string): id is string {
  return typeof id === 'string' && (type === 'docker_volume' ? id === expectedName : /^[a-f0-9]{64}$/.test(id));
}

async function assertLiveOwnership(resource: { type: DockerResourceType; id: string; name: string },
  attestationOptions: AttestationOptions): Promise<void> {
  const values = JSON.parse(await attestationOptions.run([...inspectCommand[resource.type], resource.id]));
  const container = resource.type === 'docker_container';
  const { name, labels } = dockerResourceIdentity(values[0], container);
  if (values.length !== 1 || name !== resource.name || labels?.['agent-runtime.owner'] !== attestationOptions.owner)
    throw Error('Retained resource ownership changed');
  if (container && labels?.['agent-runtime.configuration'] !== attestationOptions.configurationDigest?.slice(7))
    throw Error('Retained resource ownership changed');
}

function dockerResourceIdentity(dockerResource: any, container: boolean): { name?: string; labels?: Record<string, string> } {
  if (container) return { name: dockerResource?.Name?.replace(/^\//, ''), labels: dockerResource?.Config?.Labels };
  return { name: dockerResource?.Name, labels: dockerResource?.Labels };
}

export function readOwnedJson(directory: string, name: string): any {
  if (!/^[a-zA-Z0-9._-]+$/.test(name)) throw Error('Invalid retained filename');
  const path = join(directory, name), stat = lstatSync(path);
  if (!isOwnedFile(stat) || (stat.mode & 0o022) || stat.size > 1_048_576) throw Error('Unsafe retained metadata');
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { throw Error('Invalid retained metadata'); }
}

/** Durable provider facts, never guest output or provider credentials. */
export function retainOwnedJson(directory: string, name: string, document: unknown): void {
  if (!/^[a-zA-Z0-9._-]+$/.test(name)) throw Error('Invalid retained filename');
  const text = canonicalJson(document), path = join(directory, name);
  let descriptor: number;
  try { descriptor = openSync(path, 'wx', 0o600); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    if (canonicalJson(readOwnedJson(directory, name)) !== text) throw Error('Retained fact conflict');
    return;
  }
  try { writeFileSync(descriptor, text); fsyncSync(descriptor); } finally { closeSync(descriptor); }
  const directoryDescriptor = openSync(directory, 'r');
  try { fsyncSync(directoryDescriptor); } finally { closeSync(directoryDescriptor); }
}
