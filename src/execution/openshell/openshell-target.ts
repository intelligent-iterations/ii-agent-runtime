import { mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, networkInterfaces } from 'node:os';
import { isIPv4 } from 'node:net';
import { join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { validateWorkerResources } from '../worker-resources.js';
import { chosenRecorder } from '../../telemetry/current-run.js';
import { DeploymentSteps, workerDetails } from '../deployment-steps.js';
import { currentHosting, recordedTarget } from '../recorded-target.js';
import type { ExecutionContext, ExecutionTarget, Isolation, Worker, WorkerCommandRunner, WorkerResources } from '../execution-target.js';
import { runTrustedProcess, type ProcessRunner } from '../host-process/trusted-process.js';
import { assertOpenShellSetup, runOpenShellSetup } from './openshell-worker-setup.js';
import { TargetOperations } from '../target-operations.js';
import { openshellPolicy, openshellSetupPolicy, type OpenShellPolicy, OPENSHELL_WORKSPACE } from './openshell-policy.js';

export interface OpenShellHost {
  /** Infrastructure address on which this process can listen and the sandbox supervisor can reach it. */
  gatewayAddress?: string;
  /** Existing CLI registration and client certificates. Never copied into the worker. */
  configDirectory?: string;
}

function gatewayAddress(configured?: string): string {
  const addresses = configured ? [configured] : [...new Set(Object.values(networkInterfaces()).flatMap(entries =>
    (entries ?? []).filter(entry => entry.family === 'IPv4' && !entry.internal).map(entry => entry.address)))];
  if (addresses.length !== 1 || !isIPv4(addresses[0]!) || /^(127|169\.254|0)\./.test(addresses[0]!)) {
    throw Error('OpenShell needs one reachable host IPv4 address; set host.openshell.gatewayAddress when the host has multiple interfaces');
  }
  return addresses[0]!;
}

import { OpenShellPolicyControl } from './openshell-policy-control.js';

interface OpenShellTargetOptions {
  /** Host directory under which OpenShell stages each target's policy and working files. */
  parent: string;
  executablePath: string;
  host?: OpenShellHost;
  process?: ProcessRunner;
  wait?: (milliseconds: number) => Promise<void>;
}
type Phase = 'new' | 'provisioning' | 'ready' | 'transitioning' | 'failed' | 'retired' | 'closing' | 'closed';
type NetworkPolicy = 'sealed' | 'changing' | 'connected';
type SetupOptions = Parameters<Worker['setup']>[1];
type SetupResult = Awaited<ReturnType<Worker['setup']>>;

/** Experimental pinned CLI adapter. OpenShell owns the sandbox; the host gateway owns workload credentials. */
export function openshellTarget(targetOptions: OpenShellTargetOptions): ExecutionTarget {
  return recordedTarget(new OpenShellExecution(targetOptions), { placement: { hosting: currentHosting(), isolation: 'openshell' } });
}

class OpenShellExecution implements ExecutionTarget {
  private readonly operations: TargetOperations;
  private readonly owner = randomBytes(16).toString('hex');
  private readonly name = `ii-${this.owner.slice(0, 16)}`; // The pinned CLI caps names at 19 characters.
  private readonly parentDirectory: string;
  private readonly directory: string;
  private readonly environment: Record<string, string>;
  private readonly policy: OpenShellPolicyControl;
  private readonly wait: (delayMs: number) => Promise<unknown>;
  private phase: Phase = 'new';
  private steps = new DeploymentSteps();
  private networkPolicy: NetworkPolicy = 'sealed';
  private directoryCreated = false;
  private sandboxMayExist = false;
  private isolated = false;
  private running = 0;
  private setupUsed = false;
  private closePromise: Promise<void> | undefined;
  private transition: Promise<unknown> | undefined;
  private sealPromise: Promise<void> | undefined;

  constructor(private readonly options: OpenShellTargetOptions) {
    this.operations = new TargetOperations(options.process ?? runTrustedProcess);
    this.parentDirectory = resolve(options.parent);
    this.directory = join(this.parentDirectory, `agent-runtime-${this.owner}`);
    this.environment = hostEnvironment(this.directory, options);
    this.wait = options.wait ?? delay;
    this.policy = new OpenShellPolicyControl(this.name, join(this.directory, 'policy.yaml'),
      { cli: (args, timeout, cleanup) => this.cli(args, timeout, cleanup), wait: delayMs => this.wait(delayMs) });
  }

  async provision(resources: WorkerResources, context?: ExecutionContext): Promise<Worker> {
    if (this.phase !== 'new') throw Error('OpenShell provisioning session already used');
    this.phase = 'provisioning';
    this.steps = new DeploymentSteps(chosenRecorder(context?.record));
    const checked = validateWorkerResources(resources);
    assertSupportedResources(checked);
    this.steps.validated(checked);
    this.operations.start(checked.timeoutSeconds, context);
    const address = gatewayAddress(this.options.host?.gatewayAddress);
    this.createDirectory();
    await this.steps.run('worker', workerDetails('openshell', checked), () => this.createSandbox(checked));
    if (this.phase !== 'provisioning') throw Error('OpenShell provisioning was interrupted');
    this.phase = 'ready';
    return this.worker(address, context);
  }

  close(): Promise<void> {
    if (this.phase === 'closed') return Promise.resolve();
    if (this.closePromise) return this.closePromise;
    this.phase = 'closing';
    const closing = this.sandboxMayExist ? this.steps.run('teardown', {}, () => this.teardown()) : this.teardown();
    this.closePromise = closing;
    void closing.catch(() => { this.closePromise = undefined; });
    return closing;
  }

  private worker(address: string, context: ExecutionContext | undefined): Worker {
    return {
      workspace: OPENSHELL_WORKSPACE,
      run: request => this.run(request),
      load: source => this.exclusive(() => this.load(source)),
      setup: (commands, setup) => this.exclusive(() => this.setup(commands, { address, setup, context })),
      isolate: () => this.exclusive(() => this.isolate(address)),
    };
  }

  private createDirectory(): void {
    if (realpathSync(this.parentDirectory) !== this.parentDirectory || statSync(this.parentDirectory).uid !== process.getuid?.())
      throw Error('Unsafe OpenShell provisioning parent');
    mkdirSync(this.directory, { mode: 0o700 });
    this.directoryCreated = true;
    writeFileSync(join(this.directory, '.owner'), this.owner, { mode: 0o600, flag: 'wx' });
  }

  private async createSandbox(resources: WorkerResources): Promise<void> {
    await this.policy.assertVersions();
    const sealed = openshellPolicy();
    this.policy.write(sealed);
    // A lost CLI reply can still mean that creation succeeded remotely.
    this.sandboxMayExist = true;
    await this.cli(['sandbox', 'create', '--name', this.name, '--from', resources.image,
      '--cpu', String(resources.cpu), '--memory', `${resources.memoryMiB}Mi`,
      '--policy', this.policy.path, '--no-auto-providers', '--approval-mode', 'manual', '--detach', '--output', 'json',
      '--label', `agent-runtime.owner=${this.owner}`, '--', '/bin/sleep', String(resources.timeoutSeconds)], 300_000);
    await this.policy.disableAdvisor();
    await this.policy.check(sealed);
  }

  private usable(): void {
    if (this.phase !== 'ready') throw Error('OpenShell worker is not available in this lifecycle state');
  }

  private async exclusive<T>(action: () => Promise<T>): Promise<T> {
    this.usable();
    if (this.running) throw Error('OpenShell commands are still running');
    this.phase = 'transitioning';
    try {
      const operation = action();
      this.transition = operation;
      return await operation;
    } catch (error) {
      if (this.phase === 'transitioning') this.phase = 'failed';
      throw error;
    } finally {
      if (this.phase === 'transitioning') this.phase = 'ready';
      this.transition = undefined;
    }
  }

  private assertOwnership(): void {
    if (realpathSync(this.directory) !== this.directory || readFileSync(join(this.directory, '.owner'), 'utf8') !== this.owner)
      throw Error('OpenShell work directory ownership changed');
  }

  private cli(args: string[], timeoutMs = 60_000, cleanup = false): Promise<string> {
    return this.operations.run({ command: 'openshell', args, cwd: this.directory, env: this.environment, timeoutMs, maxOutputBytes: 1_048_576 }, cleanup);
  }

  private rawRun(request: Parameters<WorkerCommandRunner>[0], cleanup = false): Promise<string> {
    this.assertOwnership();
    return this.operations.run({ ...request, command: 'openshell',
      args: ['sandbox', 'exec', '-n', this.name, '--no-tty', '--no-login-shell', '--timeout', String(Math.ceil(request.timeoutMs / 1_000)),
        '--', request.command, ...request.args], cwd: this.directory, env: this.environment }, cleanup);
  }

  private async run(request: Parameters<WorkerCommandRunner>[0]): Promise<string> {
    this.usable();
    this.running++;
    try { return await this.rawRun(request); }
    finally { this.running--; }
  }

  private async load(source: string): Promise<void> {
    if (this.isolated) throw Error('OpenShell source loading is closed after isolation');
    this.assertOwnership();
    const archive = join(this.directory, 'source.tar');
    try {
      await this.operations.run({ command: 'tar', args: ['-C', source, '-cf', archive, '.'], cwd: this.directory, env: this.environment,
        timeoutMs: 120_000, maxOutputBytes: 65_536 });
      if (statSync(archive).size > 512 * 1_048_576) throw Error('Repository too large to load');
      await this.cli(['sandbox', 'upload', this.name, archive, `${OPENSHELL_WORKSPACE}/source.tar`, '--no-git-ignore'], 120_000);
      await this.unpackSource();
    } finally {
      rmSync(archive, { force: true });
    }
  }

  private async unpackSource(): Promise<void> {
    const repository = `${OPENSHELL_WORKSPACE}/repository`;
    const archive = `${OPENSHELL_WORKSPACE}/source.tar`;
    await this.rawRun({ command: 'mkdir', args: ['-p', repository, `${OPENSHELL_WORKSPACE}/user`], timeoutMs: 20_000, maxOutputBytes: 65_536 });
    await this.rawRun({ command: 'tar', args: ['-xf', archive, '--no-same-owner', '-C', repository], timeoutMs: 120_000, maxOutputBytes: 65_536 });
    await this.rawRun({ command: 'rm', args: ['--', archive], timeoutMs: 20_000, maxOutputBytes: 65_536 });
  }

  private async setup(commands: string[], { address, setup, context }: {
    address: string; setup: SetupOptions; context: ExecutionContext | undefined;
  }): Promise<SetupResult> {
    if (this.isolated || this.setupUsed) throw Error('OpenShell setup phase already closed');
    assertOpenShellSetup(commands, setup.timeoutMs);
    this.setupUsed = true;
    return runOpenShellSetup(commands, setup, { address, context,
      run: (request, cleanup) => this.rawRun(request, cleanup),
      exposeProxy: port => this.changePolicy(openshellSetupPolicy(address, port), 'changing'),
      seal: cleanup => this.changePolicy(openshellPolicy(), 'sealed', cleanup),
    });
  }

  private async isolate(address: string): Promise<Isolation> {
    if (this.isolated) throw Error('OpenShell worker already isolated');
    await this.policy.check(openshellPolicy());
    this.isolated = true;
    return {
      address,
      connect: port => this.exclusive(() => this.connectGateway(address, port)),
      close: () => this.seal(),
    };
  }

  private async connectGateway(address: string, port: number): Promise<void> {
    if (this.networkPolicy === 'connected') throw Error('OpenShell gateway already connected');
    await this.changePolicy(openshellPolicy(address, port), 'connected');
  }

  private async changePolicy(policy: OpenShellPolicy, phase: NetworkPolicy, cleanup = false): Promise<void> {
    if (phase !== 'sealed') this.networkPolicy = 'changing';
    await this.policy.apply(policy, cleanup);
    this.networkPolicy = phase;
  }

  private async seal(): Promise<void> {
    if (this.phase === 'closing') {
      await this.closePromise;
      return;
    }
    if (this.sealPromise) return this.sealPromise;
    if (this.phase === 'closed') return;
    this.phase = 'retired';
    this.sealPromise = this.sealNetwork();
    return this.sealPromise;
  }

  private async sealNetwork(): Promise<void> {
    await this.operations.cancel();
    await this.transition?.catch(() => {});
    if (this.networkPolicy !== 'sealed') await this.changePolicy(openshellPolicy(), 'sealed', true);
  }

  private async teardown(): Promise<void> {
    await this.operations.cancel();
    await this.transition?.catch(() => {});
    await this.sealPromise?.catch(() => {});
    if (this.sandboxMayExist) await this.deleteSandbox();
    if (this.directoryCreated) this.removeDirectory();
    this.phase = 'closed';
  }

  private async deleteSandbox(): Promise<void> {
    this.assertOwnership();
    if (!await this.sandboxPresent()) return;
    // A lost reply can follow a successful deletion. Read back until absence is confirmed.
    try { await this.cli(['sandbox', 'delete', this.name], 60_000, true); } catch { /* Verify below. */ }
    for (let attempt = 0; attempt < 30; attempt++) {
      if (!await this.sandboxPresent()) return;
      await this.wait(1_000);
    }
    throw Error('OpenShell sandbox cleanup unconfirmed');
  }

  private async sandboxPresent(): Promise<boolean> {
    const list = JSON.parse(await this.cli(['sandbox', 'list', '--output', 'json', '--selector', `agent-runtime.owner=${this.owner}`], 60_000, true));
    if (!Array.isArray(list.sandboxes) || list.next_page_token || list.sandboxes.length > 1 ||
      list.sandboxes.some((sandbox: { name?: unknown }) => sandbox?.name !== this.name))
      throw Error('OpenShell cleanup response is incomplete or ownership differs');
    return list.sandboxes.length !== 0;
  }

  private removeDirectory(): void {
    try { this.assertOwnership(); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !this.sandboxMayExist) return;
      throw error;
    }
    rmSync(this.directory, { recursive: true });
  }
}

function hostEnvironment(directory: string, targetOptions: OpenShellTargetOptions): Record<string, string> {
  return { PATH: targetOptions.executablePath, HOME: directory,
    XDG_CONFIG_HOME: targetOptions.host?.configDirectory ?? process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'),
    OPENSHELL_TELEMETRY_ENABLED: 'false', OPENSHELL_COLOR: 'never' };
}

function assertSupportedResources(checked: WorkerResources): void {
  if (checked.diskGiB !== undefined) throw Error('Bounded disk workspace is unsupported by this OpenShell adapter');
  if (checked.userNamespaces) throw Error('Nested user namespaces are unsupported by this OpenShell adapter');
}
