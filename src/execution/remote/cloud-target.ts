import { connectRemoteWorker } from './remote-worker.js';
import type { RemoteSession } from './remote-command-session.js';
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chosenRecorder } from '../../telemetry/current-run.js';
import { DeploymentSteps, workerDetails } from '../deployment-steps.js';
import { recordedTarget } from '../recorded-target.js';
import type { ExecutionContext, ExecutionTarget, Worker, WorkerResources } from '../execution-target.js';
import type { RuntimeConfiguration } from '../../configuration/runtime-configuration.js';
import { compileDeployment, writeDeployment } from '../../deployment/compile-deployment.js';
import { planDeployment, applyDeployment } from '../../deployment/deployment-operations.js';
import { validateWorkerResources } from '../worker-resources.js';
import { runTrustedProcess, type ProcessRunner } from '../host-process/trusted-process.js';
import { TargetOperations } from '../target-operations.js';
import { sshSession, type SshSessionOptions } from './ssh-session.js';

export type CloudHosting = Extract<NonNullable<RuntimeConfiguration['environment']['hosting']>, { ssh: unknown }>;
export interface CloudTargetOptions {
  hosting: CloudHosting;
  isolation: 'docker' | 'openshell';
  /** Directory on the control host in which to stage this cloud deployment. */
  parent: string;
  executablePath: string;
  /** Provider authentication stays on the initiating trusted host, never in the worker or its configuration. */
  environment: Record<string, string>;
  process?: ProcessRunner;
  session?: (sshOptions: SshSessionOptions) => RemoteSession;
}

interface CloudDeployment {
  owner: string;
  directory: string;
  artifact: ReturnType<typeof compileDeployment>;
}
interface HostDeadline { deadline: number; signal: AbortSignal | undefined }

/** Provisions the configured host and exposes its worker through authenticated SSH. */
export function cloudTarget(options: CloudTargetOptions): ExecutionTarget {
  const { provider, infrastructure, providerConfiguration } = options.hosting;
  const location = declaredLocation({ ...infrastructure, ...providerConfiguration });
  return recordedTarget(new CloudExecution(options, cloudDeployment(options)),
    { placement: { hosting: provider, isolation: options.isolation, ...(location ? { location } : {}) } });
}

function cloudDeployment(options: CloudTargetOptions): CloudDeployment {
  const owner = randomBytes(16).toString('hex');
  const directory = join(options.parent, `host-${owner}`);
  const artifact = compileDeployment({ schemaVersion: 1, id: `ii-${owner.slice(0, 24)}`, provider: options.hosting.provider,
    infrastructure: options.hosting.infrastructure, providerConfiguration: options.hosting.providerConfiguration });
  return { owner, directory, artifact };
}

class CloudExecution implements ExecutionTarget {
  private readonly operations: TargetOperations;
  private steps = new DeploymentSteps();
  private attempted = false;
  private applied = false;
  private closed = false;
  private remote: RemoteSession | undefined;
  private closing: Promise<void> | undefined;

  constructor(private readonly options: CloudTargetOptions, private readonly deployment: CloudDeployment) {
    this.operations = new TargetOperations(options.process ?? runTrustedProcess, 300_000);
  }

  async provision(requestedResources: WorkerResources, context?: ExecutionContext): Promise<Worker> {
    if (this.attempted || this.closed) throw Error('Cloud target already used');
    if (!['docker', 'openshell'].includes(this.options.isolation)) throw Error('Unknown isolation provider');
    this.attempted = true;
    this.steps = new DeploymentSteps(chosenRecorder(context?.record));
    const resources = validateWorkerResources(requestedResources);
    this.steps.validated(resources);
    const deadline = Math.min(context?.deadlineMs ?? Infinity, Date.now() + resources.timeoutSeconds * 1_000);
    this.operations.start(resources.timeoutSeconds, context);
    const planDigest = await this.plan();
    const address = await this.steps.run('host', this.hostDetails(), () => this.startHost(planDigest, { deadline, signal: context?.signal }));
    const remote = this.openRemote(address);
    this.remote = remote;
    return this.steps.run('worker', workerDetails(this.options.isolation, resources), () => connectRemoteWorker({ remote, resources,
      directory: this.deployment.directory, owner: this.deployment.owner,
      executablePath: this.options.executablePath, execute: request => this.operations.run(request), deadlineMs: deadline,
      ...(context ? { signal: context.signal } : {}) }));
  }

  close(): Promise<void> {
    if (this.closed) return Promise.resolve();
    return this.closing ??= this.applied ? this.steps.run('teardown', this.hostDetails(), () => this.teardown()) : this.teardown();
  }

  private operator(cleanup = false) {
    const process: ProcessRunner = request => this.operations.run(request, cleanup);
    return { directory: this.deployment.directory, environment: { ...this.options.environment, PATH: this.options.executablePath }, process };
  }

  private hostDetails() {
    const { provider, providerConfiguration, infrastructure } = this.options.hosting;
    const location = declaredLocation({ ...infrastructure, ...providerConfiguration });
    return { provider, ...(location ? { location } : {}) };
  }

  /** Writes the compiled files and saves a plan for them. Nothing exists at the provider yet. */
  private async plan(): Promise<string> {
    const { directory, artifact, owner } = this.deployment;
    writeDeployment(directory, artifact);
    writeFileSync(join(directory, '.owner'), owner, { flag: 'wx', mode: 0o600 });
    this.steps.compiled({ provider: artifact.provider, configurationDigest: artifact.configurationDigest, files: Object.keys(artifact.files).sort() });
    const { planDigest } = await this.steps.run('plan', {}, () => planDeployment(this.operator()), plan => ({ planDigest: plan.planDigest }));
    return planDigest;
  }

  /** Applies exactly the saved plan and waits until the host can start a worker. */
  private async startHost(planDigest: string, hostDeadline: HostDeadline): Promise<string> {
    // The provider may create a resource even if its reply is lost.
    this.applied = true;
    const deploymentResult = await applyDeployment(this.operator(), planDigest);
    const address = (deploymentResult.outputs as { address?: { value?: unknown } }).address?.value;
    if (typeof address !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(address)) throw Error('Cloud host address invalid');
    if (!this.options.session) await this.waitForCloudInit(address, hostDeadline);
    return address;
  }

  private openRemote(address: string): RemoteSession {
    const { hosting, session, executablePath, isolation } = this.options;
    return (session ?? sshSession)({ address, ...hosting.ssh, directory: this.deployment.directory, executablePath,
      executorImage: hosting.executorImage, isolation, owner: this.deployment.owner });
  }

  private async waitForCloudInit(address: string, { deadline, signal }: HostDeadline): Promise<void> {
    // Probe with pinned SSH host keys. Never replay a provisioning request.
    const args = startupProbeArguments(address, this.options.hosting.ssh);
    for (let attempt = 0; attempt < 60; attempt++) {
      if (await this.probeHost(args, deadline)) return;
      if (signal?.aborted || deadline - Date.now() <= 1) throw Error('Cloud host startup expired');
      await delay(1_000, undefined, signal ? { signal } : {});
    }
    throw Error('Cloud host did not become ready');
  }

  private async probeHost(args: string[], deadline: number): Promise<boolean> {
    try {
      await this.operations.run({ command: 'ssh', args, cwd: this.deployment.directory, env: { PATH: this.options.executablePath },
        timeoutMs: Math.min(30_000, Math.max(1, deadline - Date.now())), maxOutputBytes: 65_536 });
      return true;
    } catch {
      return false;
    }
  }

  private async teardown(): Promise<void> {
    await this.operations.cancel();
    const remoteCleanupConfirmed = await closeRemote(this.remote);
    if (this.applied) await this.destroyDeployment();
    // Keep deployment evidence, including incomplete cleanup, for explicit recovery.
    if (this.attempted) writeFileSync(join(this.deployment.directory, 'cleanup.json'),
      JSON.stringify({ hostDestroyed: this.applied, remoteCleanupConfirmed }), { mode: 0o600 });
    this.closed = true;
    if (!remoteCleanupConfirmed) throw Error('Remote worker cleanup unconfirmed; host destruction confirmed');
  }

  private async destroyDeployment(): Promise<void> {
    const { directory, owner } = this.deployment;
    if (readFileSync(join(directory, '.owner'), 'utf8') !== owner) throw Error('Cloud deployment ownership changed');
    const plan = await planDeployment(this.operator(true), 'destroy');
    await applyDeployment(this.operator(true), plan.planDigest);
  }
}

/** Where the host was declared to run, under whichever name its provider uses. */
function declaredLocation(declared: Record<string, unknown>): string | undefined {
  const location = declared.region ?? declared.location ?? declared.zone;
  return typeof location === 'string' ? location : undefined;
}

function startupProbeArguments(address: string, ssh: CloudHosting['ssh']): string[] {
  return ['-F', '/dev/null', '-T', '-p', String(ssh.port ?? 22),
    '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'IdentitiesOnly=yes',
    '-o', 'GlobalKnownHostsFile=/dev/null', '-o', 'ConnectTimeout=5', '-o', `UserKnownHostsFile=${ssh.knownHostsFile}`,
    '-i', ssh.identityFile, `${ssh.user}@${address}`, 'sudo -n cloud-init status --wait && sudo -n docker info >/dev/null'];
}

async function closeRemote(remote: RemoteSession | undefined): Promise<boolean> {
  if (!remote) return true;
  let confirmed = true;
  try { await remote.request('close', {}, { timeoutMs: 60_000 }); }
  catch { confirmed = false; }
  finally { await remote.close().catch(() => { confirmed = false; }); }
  return confirmed;
}
