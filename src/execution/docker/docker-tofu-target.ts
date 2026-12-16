import { dockerDaemonIdentity, dockerImplementationDigest, privateDirectory, retainOwnedJson, type DockerTargetCheckpoint, type DockerTargetReference } from './docker-retained-state.js';
import { canonicalJson, digest } from '../../configuration/runtime-configuration.js';
import { validateWorkerResources } from '../worker-resources.js';
import { runTrustedProcess, type ProcessRunner } from '../host-process/trusted-process.js';
import { dockerWorkerCommand, dockerWorkerSession } from './docker-worker-command.js';
import { mkdirSync, readdirSync, readFileSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { openTofuWorker, ProvisionedWorker } from './docker-worker-provisioning.js';
import { chosenRecorder } from '../../telemetry/current-run.js';
import { DeploymentSteps, workerDetails } from '../deployment-steps.js';
import { currentHosting, recordedTarget } from '../recorded-target.js';
import type { ExecutionContext, ExecutionTarget, Worker, WorkerResources } from '../execution-target.js';

import type { isolateWorkerNetwork } from './docker-worker-network.js';
import type { loadWorkerSource, runWorkerSetup } from './docker-worker-setup.js';

export interface DockerWorkerOperations {
  openTofuWorker: typeof openTofuWorker;
  isolateWorkerNetwork: typeof isolateWorkerNetwork;
  loadWorkerSource: typeof loadWorkerSource;
  runWorkerSetup: typeof runWorkerSetup;
}

export interface DockerTargetOptions {
  /** Host directory under which a private working directory is created for the target. */
  parent: string;
  checkpoint?: (value: DockerTargetCheckpoint) => Promise<void>;
  process?: ProcessRunner;
  workspaceHelperImage?: string;
  namespacePolicyImage?: string;
  executablePath: string;
  services: DockerWorkerOperations;
}

/** An explicitly bound Docker host that provisions one worker per target. */
export function dockerTofuTarget(targetOptions: DockerTargetOptions): ExecutionTarget {
  return recordedTarget(new DockerExecution(targetOptions), { placement: { hosting: currentHosting(), isolation: 'docker' } });
}

class DockerExecution implements ExecutionTarget {
  private readonly owner = randomBytes(16).toString('hex');
  private readonly work: string;
  private attempted = false;
  private created = false;
  private closed = false;
  private reference: DockerTargetReference | undefined;
  private provisioner: ReturnType<typeof openTofuWorker> | undefined;
  private steps = new DeploymentSteps();

  constructor(private readonly options: DockerTargetOptions) {
    this.work = join(options.parent, `agent-runtime-${this.owner}`);
  }

  async provision(resources: WorkerResources, context?: ExecutionContext): Promise<Worker> {
    if (this.attempted || this.closed) throw Error('Target session already used');
    this.attempted = true;
    this.steps = new DeploymentSteps(chosenRecorder(context?.record));
    const checked = validateWorkerResources(resources);
    this.steps.validated(checked);
    const execution = targetDeadline(checked, context);
    if (this.options.checkpoint) {
      this.reference = await this.trustedReference(checked, execution);
      await this.saveCheckpoint('preparing');
      assertActive(execution);
    }
    const provisioner = this.openProvisioner();
    this.provisioner = provisioner;
    if (this.reference) {
      await this.saveCheckpoint('provisioning');
      assertActive(execution);
    }
    const worker = await this.steps.run('worker', workerDetails('docker', checked), () => provisioner.provision(checked, execution));
    return exposeWorker(worker, this.options);
  }

  async close(): Promise<void> {
    // A failed provider cleanup never counts as a cleaned run.
    if (this.closed) return;
    if (this.provisioner) await this.steps.run('teardown', {}, () => this.provisioner!.close());
    if (this.created) {
      privateDirectory(this.work, this.owner);
      if (this.reference) this.recordCleanupProof(this.reference);
    }
    if (this.reference) await this.saveCheckpoint('cleaned');
    if (this.created) this.removeWorkDirectory();
    this.closed = true;
  }

  private async trustedReference(resources: WorkerResources, context: ExecutionContext): Promise<DockerTargetReference> {
    const { parent: parentDirectory, process, executablePath, namespacePolicyImage, workspaceHelperImage } = this.options;
    privateDirectory(parentDirectory);
    const daemonId = await dockerDaemonIdentity(process ?? runTrustedProcess, { directory: parentDirectory, executablePath,
      signal: context.signal, timeoutMs: context.deadlineMs - Date.now() });
    return { schemaVersion: 1, backend: 'docker-tofu', owner: this.owner, daemonId,
      implementationDigest: dockerImplementationDigest(), resources,
      namespacePolicyImage: namespacePolicyImage ?? null, workspaceHelperImage: workspaceHelperImage ?? null };
  }

  private openProvisioner(): ReturnType<typeof openTofuWorker> {
    const { process, executablePath, workspaceHelperImage, namespacePolicyImage, services } = this.options;
    mkdirSync(this.work, { mode: 0o700 });
    this.created = true;
    writeFileSync(join(this.work, '.owner'), this.owner, { flag: 'wx', mode: 0o600 });
    return services.openTofuWorker({ parent: this.work, owner: this.owner, executablePath,
      ...(process ? { process } : {}), ...(workspaceHelperImage ? { workspaceHelperImage } : {}),
      ...(namespacePolicyImage ? { namespacePolicyImage } : {}) });
  }

  private saveCheckpoint(phase: DockerTargetCheckpoint['phase']): Promise<void> {
    return this.options.checkpoint!({ phase, reference: this.reference! });
  }

  private recordCleanupProof(reference: DockerTargetReference): void {
    retainOwnedJson(this.work, '.cleanup-proof.json', { schemaVersion: 1, owner: this.owner,
      referenceDigest: digest(canonicalJson(reference)) });
  }

  private removeWorkDirectory(): void {
    const marker = join(this.work, '.owner');
    const allowed = this.reference ? ['.owner', '.cleanup-proof.json'] : ['.owner'];
    if (realpathSync(this.work) !== this.work || readFileSync(marker, 'utf8') !== this.owner ||
        readdirSync(this.work).some(name => !allowed.includes(name))) throw Error('Work directory cleanup unconfirmed');
    if (this.reference) unlinkSync(join(this.work, '.cleanup-proof.json'));
    unlinkSync(marker);
    rmdirSync(this.work);
  }
}

function targetDeadline(resources: WorkerResources, context: ExecutionContext | undefined): ExecutionContext {
  const localDeadline = Date.now() + resources.timeoutSeconds * 1_000;
  if (context && context.deadlineMs <= localDeadline) return context;
  return { deadlineMs: localDeadline, signal: context?.signal ?? new AbortController().signal };
}

function assertActive({ signal, deadlineMs }: ExecutionContext): void {
  if (signal.aborted || Date.now() >= deadlineMs) throw Error('Docker target interrupted');
}

function exposeWorker(worker: ProvisionedWorker, { services, executablePath }: DockerTargetOptions): Worker {
  const host = { executablePath };
  return {
    workspace: '/workspace',
    run: dockerWorkerCommand(worker, host),
    open: dockerWorkerSession(worker, host),
    load: directory => services.loadWorkerSource(worker, directory, host),
    setup: (commands, setup) => services.runWorkerSetup(worker, commands, { ...host, timeoutMs: setup.timeoutMs, signal: setup.signal }),
    isolate: () => services.isolateWorkerNetwork(worker, host),
  };
}
