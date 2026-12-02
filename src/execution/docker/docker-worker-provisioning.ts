import { reconcileWorkerNetworks } from './retained-worker-networks.js';
import { attestRetainedResources, privateDirectory, readOwnedJson, verifyRetainedModule } from './docker-retained-state.js';
import { dockerDiskWorkspace } from './docker-disk-workspace.js';
import { dockerNamespacePolicy } from './namespace-policy.js';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalJson, digest } from '../../configuration/runtime-configuration.js';
import { validateWorkerResources } from '../worker-resources.js';
import type { ExecutionContext, WorkerResources } from '../execution-target.js';
import { TargetOperations } from '../target-operations.js';
import { runTrustedProcess, type ProcessRunner } from '../host-process/trusted-process.js';

import { verifyWorkerInspection } from './docker-worker-inspection.js';

export interface ProvisionedWorker { owner: string; containerId: string; networkId: string; directory: string }

interface ProvisioningOptions {
  parent: string;
  owner?: string;
  resume?: WorkerResources;
  workspaceHelperImage?: string;
  namespacePolicyImage?: string;
  process?: ProcessRunner;
  executablePath?: string;
}
interface WorkerDirectory { owner: string; directory: string; environment: Record<string, string> }
interface WorkerState extends WorkerDirectory {
  namespacePolicy?: ReturnType<typeof dockerNamespacePolicy>;
  diskWorkspace?: ReturnType<typeof dockerDiskWorkspace>;
  operations: TargetOperations;
  options: ProvisioningOptions;
  initialized: boolean;
  attempted: boolean;
  closed: boolean;
}

const initArgs = ['init', '-backend=false', '-input=false', '-lockfile=readonly', '-no-color'];
const moduleFiles = ['main.tf', '.terraform.lock.hcl'];
const variableFields = 'canonical_configuration_path,configuration_sha256,owner,resources_sha256';

export function openTofuWorker(provisioningOptions: ProvisioningOptions) {
  const workerState: WorkerState = { ...openDirectory(provisioningOptions), operations: new TargetOperations(provisioningOptions.process ?? runTrustedProcess, 360_000),
    options: provisioningOptions, initialized: false, attempted: false, closed: false };
  if (provisioningOptions.resume) restoreWorker(workerState, provisioningOptions.resume);
  return {
    provision: (resources: WorkerResources, context?: ExecutionContext) => provisionWorker(workerState, resources, context),
    close: () => closeWorker(workerState),
  };
}

function openDirectory(provisioningOptions: ProvisioningOptions): WorkerDirectory {
  const parentDirectory = trustedParent(provisioningOptions.parent);
  if (provisioningOptions.resume && !provisioningOptions.owner) throw Error('Retained worker owner is required');
  const owner = provisioningOptions.owner ?? randomBytes(16).toString('hex');
  if (!/^[a-f0-9]{32}$/.test(owner)) throw Error('Invalid worker ownership identity');
  const directory = join(parentDirectory, `worker-${owner}`);
  if (provisioningOptions.resume) privateDirectory(directory, owner);
  else {
    mkdirSync(directory, { mode: 0o700 });
    writeFileSync(join(directory, '.owner'), owner, { flag: 'wx', mode: 0o600 });
  }
  return { owner, directory, environment: { PATH: provisioningOptions.executablePath ?? '/usr/local/bin:/usr/bin:/bin', HOME: directory,
    TF_IN_AUTOMATION: '1', TF_INPUT: '0', CHECKPOINT_DISABLE: '1' } };
}

function trustedParent(path: string): string {
  const parentDirectory = resolve(path);
  if (realpathSync(parentDirectory) !== parentDirectory) throw Error('Unsafe provisioning parent');
  const stat = lstatSync(parentDirectory);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.()) throw Error('Unsafe provisioning parent');
  return parentDirectory;
}

function execute(workerState: WorkerState, { command, args }: { command: string; args: string[] },
  { timeoutMs = 120_000, cleanup = false }: { timeoutMs?: number; cleanup?: boolean } = {}): Promise<string> {
  return workerState.operations.run({ command, args, cwd: workerState.directory, env: workerState.environment, timeoutMs, maxOutputBytes: 1_048_576 }, cleanup);
}

function assertOwnership({ directory, owner }: WorkerDirectory): void {
  if (realpathSync(directory) !== directory || readFileSync(join(directory, '.owner'), 'utf8') !== owner)
    throw Error('Provisioning ownership changed');
}

function restoreWorker(workerState: WorkerState, requestedResources: WorkerResources): void {
  const validatedResources = validateWorkerResources(requestedResources);
  workerState.operations.start(validatedResources.timeoutSeconds);
  workerState.attempted = true;
  workerState.initialized = verifyRetainedInputs(workerState, validatedResources);
  if (validatedResources.userNamespaces) restoreNamespacePolicy(workerState);
  if (existsSync(join(workerState.directory, 'disk'))) restoreDiskWorkspace(workerState, validatedResources.diskGiB);
}

function verifyRetainedInputs({ directory, owner }: WorkerDirectory, workerResources: WorkerResources): boolean {
  const complete = [...moduleFiles, 'canonical.json', 'runtime.auto.tfvars.json'].every(file => existsSync(join(directory, file)));
  if (!complete) {
    if (existsSync(join(directory, 'terraform.tfstate'))) throw Error('Retained infrastructure inputs are incomplete');
    return false;
  }
  verifyRetainedModule(directory, 'docker-worker', owner);
  const canonical = readOwnedJson(directory, 'canonical.json');
  const expected = canonicalConfiguration(workerResources, retainedIsolation(workerResources, canonical, owner));
  if (canonicalJson(canonical) !== expected || !matchesVariables(readOwnedJson(directory, 'runtime.auto.tfvars.json'),
      workerVariables({ directory, owner }, workerResources, expected))) throw Error('Retained worker configuration changed');
  return true;
}

interface IsolationConfiguration { workspaceDevice?: string; namespaceProfile?: string }

function retainedIsolation(workerResources: WorkerResources, canonical: any, owner: string): IsolationConfiguration {
  const isolation: IsolationConfiguration = {};
  if (workerResources.userNamespaces) isolation.namespaceProfile = `ii-runtime-userns-${owner}`;
  if (workerResources.diskGiB !== undefined) {
    const device = canonical.environment?.workspaceDevice;
    if (!/^\/dev\/loop[0-9]+$/.test(device ?? '')) throw Error('Retained disk device changed');
    isolation.workspaceDevice = device;
  }
  return isolation;
}

function matchesVariables(actual: any, expected: ReturnType<typeof workerVariables>): boolean {
  return actual.owner === expected.owner && actual.configuration_sha256 === expected.configuration_sha256
    && actual.resources_sha256 === expected.resources_sha256 && actual.canonical_configuration_path === expected.canonical_configuration_path
    && Object.keys(actual).sort().join(',') === variableFields;
}

function restoreNamespacePolicy(workerState: WorkerState): void {
  const { owner, directory } = workerState;
  const image = workerState.options.namespacePolicyImage;
  if (!image) throw Error('Retained namespace helper is required');
  if (existsSync(join(directory, 'namespace-policy.json'))) {
    const policy = readOwnedJson(directory, 'namespace-policy.json');
    if (policy.owner !== owner || policy.profile !== `ii-runtime-userns-${owner}` || policy.image !== image)
      throw Error('Retained namespace binding changed');
  }
  workerState.namespacePolicy = namespacePolicyFor(workerState, image, true);
}

function restoreDiskWorkspace(workerState: WorkerState, diskGiB: number | undefined): void {
  if (diskGiB === undefined || !workerState.options.workspaceHelperImage) throw Error('Retained disk binding is required');
  workerState.diskWorkspace = diskWorkspaceFor(workerState, workerState.options.workspaceHelperImage, { diskGiB, resume: true });
}

async function provisionWorker(workerState: WorkerState, requestedResources: WorkerResources, context?: ExecutionContext): Promise<ProvisionedWorker> {
  if (workerState.attempted || workerState.closed) throw Error('Provisioning session already used');
  workerState.attempted = true;
  assertOwnership(workerState);
  const validatedResources = validateWorkerResources(requestedResources);
  workerState.operations.start(validatedResources.timeoutSeconds, context);
  const isolation = await configureIsolation(workerState, validatedResources);
  stageWorkerModule(workerState, validatedResources, isolation);
  await execute(workerState, { command: 'tofu', args: [...initArgs] });
  workerState.initialized = true;
  await execute(workerState, { command: 'tofu', args: ['apply', '-auto-approve', '-input=false', '-no-color'] }, { timeoutMs: 300_000 });
  const worker = await deployedWorker(workerState);
  const inspection = JSON.parse(await execute(workerState, { command: 'docker', args: ['inspect', worker.containerId] }));
  verifyWorkerInspection(inspection, worker, { config: validatedResources, ...isolation });
  return worker;
}

async function configureIsolation(workerState: WorkerState, workerResources: WorkerResources): Promise<IsolationConfiguration> {
  const isolation: IsolationConfiguration = {};
  if (workerResources.userNamespaces) {
    const image = workerState.options.namespacePolicyImage;
    if (!image) throw Error('Nested user namespaces require an explicit policy helper image');
    const policy = namespacePolicyFor(workerState, image);
    workerState.namespacePolicy = policy;
    writeFileSync(join(workerState.directory, 'namespace-policy.json'), JSON.stringify({ owner: workerState.owner, profile: policy.profile, image }),
      { flag: 'wx', mode: 0o600 });
    await policy.create();
    isolation.namespaceProfile = policy.profile;
  }
  if (workerResources.diskGiB !== undefined) {
    const image = workerState.options.workspaceHelperImage;
    if (!image) throw Error('Disk workspace requires an explicit helper image');
    const disk = diskWorkspaceFor(workerState, image, { diskGiB: workerResources.diskGiB });
    workerState.diskWorkspace = disk;
    isolation.workspaceDevice = (await disk.create()).device;
  }
  return isolation;
}

function namespacePolicyFor(workerState: WorkerState, image: string, resume = false) {
  return dockerNamespacePolicy({ owner: workerState.owner, image, directory: workerState.directory, environment: workerState.environment,
    ...(resume ? { resume } : {}), execute: (request, cleanup) => workerState.operations.run(request, cleanup) });
}

function diskWorkspaceFor(workerState: WorkerState, image: string, options: { diskGiB: number; resume?: boolean }) {
  return dockerDiskWorkspace({ owner: workerState.owner, image, directory: workerState.directory, environment: workerState.environment,
    ...options, execute: (request, cleanup) => workerState.operations.run(request, cleanup) });
}

function canonicalConfiguration(workerResources: WorkerResources, { workspaceDevice, namespaceProfile }: IsolationConfiguration): string {
  return canonicalJson({ environment: { image: workerResources.image, cpu: workerResources.cpu, memoryMiB: workerResources.memoryMiB, timeoutSeconds: workerResources.timeoutSeconds,
    ...(workspaceDevice !== undefined ? { workspaceDevice, diskGiB: workerResources.diskGiB } : {}),
    ...(namespaceProfile !== undefined ? { namespaceProfile } : {}),
  } });
}

function workerVariables({ directory, owner }: Pick<WorkerDirectory, 'directory' | 'owner'>, workerResources: WorkerResources, canonical: string) {
  return { canonical_configuration_path: join(directory, 'canonical.json'), configuration_sha256: workerResources.configurationDigest.slice(7),
    resources_sha256: digest(canonical).slice(7), owner };
}

function stageWorkerModule(workerDirectory: WorkerDirectory, workerResources: WorkerResources, isolation: IsolationConfiguration): void {
  const module = fileURLToPath(new URL('../../../modules/docker-worker/', import.meta.url));
  for (const name of moduleFiles) {
    const path = join(workerDirectory.directory, name);
    copyFileSync(join(module, name), path);
    chmodSync(path, 0o600);
  }
  const canonical = canonicalConfiguration(workerResources, isolation);
  writeFileSync(join(workerDirectory.directory, 'canonical.json'), canonical, { flag: 'wx', mode: 0o600 });
  writeFileSync(join(workerDirectory.directory, 'runtime.auto.tfvars.json'), JSON.stringify(workerVariables(workerDirectory, workerResources, canonical)), { flag: 'wx', mode: 0o600 });
}

async function deployedWorker(workerState: WorkerState): Promise<ProvisionedWorker> {
  const output = JSON.parse(await execute(workerState, { command: 'tofu', args: ['output', '-json'] })) as Record<string, { value: unknown }>;
  const containerId = output.container_id?.value;
  const networkId = output.network_id?.value;
  if (output.owner?.value !== workerState.owner || !validDockerId(containerId) || !validDockerId(networkId))
    throw Error('Provisioning output mismatch');
  return { owner: workerState.owner, directory: workerState.directory, containerId, networkId };
}

function validDockerId(dockerId: unknown): dockerId is string {
  return typeof dockerId === 'string' && /^[a-f0-9]{64}$/.test(dockerId);
}

async function closeWorker(workerState: WorkerState): Promise<void> {
  if (workerState.closed) return;
  await workerState.operations.cancel();
  assertOwnership(workerState);
  if (workerState.initialized) await destroyWorkerResources(workerState);
  else if (workerState.options.resume && await containersRemain(workerState, true))
    throw Error('Retained worker cleanup requires provider state');
  await workerState.diskWorkspace?.close();
  await workerState.namespacePolicy?.close();
  if (cleanupNeedsVerification(workerState) && await containersRemain(workerState, false)) throw Error('Worker helper cleanup unconfirmed');
  assertOwnership(workerState);
  rmSync(workerState.directory, { recursive: true });
  workerState.closed = true;
}

function cleanupNeedsVerification(workerState: WorkerState): boolean {
  return !!(workerState.initialized || workerState.diskWorkspace || workerState.namespacePolicy || workerState.options.resume);
}

async function destroyWorkerResources(workerState: WorkerState): Promise<void> {
  const resume = workerState.options.resume;
  if (resume) {
    await attestRetainedResources({ directory: workerState.directory, owner: workerState.owner, module: 'docker-worker',
      configurationDigest: resume.configurationDigest, run: args => cleanupCommand(workerState, 'docker', args) });
    await cleanupCommand(workerState, 'tofu', [...initArgs]);
  }
  await execute(workerState, { command: 'tofu', args: ['destroy', '-auto-approve', '-input=false', '-no-color'] }, { timeoutMs: 300_000, cleanup: true });
  const containerRemains = await containersRemain(workerState, true);
  const networks = await listOwnedNetworks(workerState);
  if (containerRemains) throw Error('Worker cleanup unconfirmed');
  await reconcileWorkerNetworks({ directory: workerState.directory, owner: workerState.owner, run: (name, args) => cleanupCommand(workerState, name, args) });
  if (networks.trim() && (await listOwnedNetworks(workerState)).trim()) throw Error('Worker network cleanup unconfirmed');
}

async function containersRemain(workerState: WorkerState, workerOnly: boolean): Promise<boolean> {
  const args = ['ps', '--all', '--quiet', '--filter', `label=agent-runtime.owner=${workerState.owner}`];
  if (workerOnly) args.push('--filter', `name=^/agent-runtime-${workerState.owner}$`);
  return !!(await cleanupCommand(workerState, 'docker', args)).trim();
}

function listOwnedNetworks(workerState: WorkerState): Promise<string> {
  return cleanupCommand(workerState, 'docker', ['network', 'ls', '--quiet', '--filter', `label=agent-runtime.owner=${workerState.owner}`]);
}

function cleanupCommand(workerState: WorkerState, command: string, args: string[]): Promise<string> {
  return execute(workerState, { command, args }, { cleanup: true });
}
