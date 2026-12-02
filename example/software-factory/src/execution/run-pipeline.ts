import { workerResources } from '@intelligent-iterations/ii-agent-runtime/pipeline';
import { withRunTelemetry, type RunTelemetryObservation } from '@intelligent-iterations/ii-agent-runtime/runtime';
import type { CompiledFactoryRuntime } from '../runtime.js';
import { consumerNames, type ConsumerIdentity } from '../hub/consumer-identity.js';
import { planSetup } from './setup-plan.js';
import { ChangeRequestRefused, type ExecutionTarget, type SetupResult, type Harness, type Intake, type ModelProvider, type ModelSession, type PipelineEvent,
  type Authorization, type Isolation, type PipelineOutcome, type PipelineTask, type SourceHost, type Worker, type WorkerResult } from './pipeline-ports.js';

export interface PipelinePorts {
  intake: Intake;
  source: SourceHost;
  target: ExecutionTarget;
  harness: Harness;
  model: ModelProvider;
  /** Who runs the pipeline; names the task branch. */
  consumer: ConsumerIdentity;
  /** Opens the worker's gateway on the isolated network: model and code-host requests, with credentials added outside. */
  gateway(gatewayBinding: { address: string; grants: Awaited<ReturnType<SourceHost['workerGrants']>>; model: ModelSession; signal: AbortSignal }): Promise<{
    endpoint: string; port: number; token: string; snapshot(): unknown; close(): Promise<void> }>;
  /** Drops secrets the composition root still holds, whatever the outcome. */
  dispose(): void;
}
export interface RunOptions {
  onEvent?(event: PipelineEvent): Promise<void>;
  /** Title and body of the change request opened for pushed work; without it no change request is opened. */
  describeChange?(task: PipelineTask): { title: string; body: string };
  report?: Record<string, unknown>;
}

const SAFE_PART = /^[a-z0-9][a-z0-9-]{0,39}$/;

interface PipelineRequest {
  compiled: CompiledFactoryRuntime;
  ports: PipelinePorts;
  options: RunOptions;
}
interface CleanupTask { name: string; close(): Promise<void> }
type WorkerGateway = Awaited<ReturnType<PipelinePorts['gateway']>>;

/** Run the application stages with an explicit cleanup and telemetry scope. */
export async function runPipeline(compiled: CompiledFactoryRuntime, ports: PipelinePorts, runOptions: RunOptions = {}): Promise<PipelineOutcome> {
  return withRunTelemetry(compiled.telemetry, { runtime: 'software-factory' },
    telemetry => new PipelineRun({ compiled, ports, options: runOptions }, telemetry).run());
}

class PipelineRun {
  private readonly report: Record<string, unknown>;
  private readonly cleanup: CleanupTask[];
  private readonly abort = new AbortController();
  private readonly deadline: number;
  private readonly timer: ReturnType<typeof setTimeout>;
  private readonly names: ReturnType<typeof consumerNames>;
  private model: ModelSession | undefined;
  private gateway: WorkerGateway | undefined;
  private failed = true;
  private started = false;

  constructor(private readonly request: PipelineRequest, private readonly telemetry: RunTelemetryObservation) {
    const { compiled, ports } = request;
    this.names = consumerNames(ports.consumer);
    if (!SAFE_PART.test(ports.intake.runId)) throw Error('Invalid run identity');
    this.cleanup = [{ name: ports.source.name, close: () => ports.source.close() }];
    const timeout = compiled.configuration.limits.timeoutMinutes * 60_000;
    this.deadline = Date.now() + timeout;
    this.timer = setTimeout(this.interrupt, timeout);
    process.once('SIGTERM', this.interrupt);
    process.once('SIGINT', this.interrupt);
    this.report = initialReport(request);
  }

  async run(): Promise<PipelineOutcome> {
    try {
      await this.stages();
    } catch {
      await this.reportFailure();
    } finally {
      await this.finish();
    }
    const { report, started, failed } = this;
    if (report.status === 'denied') this.telemetry.setStatus('denied');
    else if (report.status === 'interrupted') this.telemetry.setStatus('cancelled');
    else if (failed) this.telemetry.setStatus('failed');
    return { report, started, failed: failed && report.status !== 'denied' };
  }

  private interrupt = (): void => { this.abort.abort(); };

  private async stages(): Promise<void> {
    const approved = await this.authorize();
    if (!approved || !await this.admit(approved.authorization)) return;
    const { authorization, base } = approved;
    const worker = await this.provision();
    const plan = await this.checkout(worker, base);
    const setup = plan ? await this.setup(worker, plan) : undefined;
    this.assertTimeRemaining();
    const channel = await this.openWorkerChannel(worker);
    const launch = await this.confirm(authorization);
    const workerResult = await this.execute(worker, { launch, base, setup }, channel);
    if (base !== undefined) await this.deliver({ branch: workerResult.branch, base }, launch.task);
    this.report.phase = 'completed';
  }

  private async authorize(): Promise<{ authorization: Authorization; base: string | undefined } | undefined> {
    const { intake, source } = this.request.ports;
    this.report.phase = 'authorization';
    const authorization = await intake.authorize();
    this.report.authorization = authorization.decision;
    if (!authorization.allowed) {
      await this.deny({ type: 'denied', reason: authorization.reason, stage: 'authorization' });
      return;
    }
    if (!SAFE_PART.test(authorization.task.reference)) throw Error('Invalid task reference');
    const base = authorization.base;
    if (base !== undefined) this.report.base = base;
    if (base !== undefined && base !== authorization.defaultBranch && !await source.baseExists(base)) {
      await this.deny({ type: 'missing-base', base });
      return;
    }
    return { authorization, base };
  }

  private async admit(authorization: Authorization): Promise<boolean> {
    const { compiled, ports } = this.request;
    this.report.phase = 'admission';
    const admission = await ports.intake.admit(authorization, compiled.setupDigest, Date.now());
    this.report.admission = admission;
    if (!admission.allowed) {
      await this.deny({ type: 'denied', reason: admission.reason, stage: 'admission' });
      return false;
    }
    await this.emit({ type: 'started' });
    this.started = true;
    return true;
  }

  private async provision(): Promise<Worker> {
    const { ports, compiled } = this.request;
    this.report.phase = 'provisioning';
    this.cleanup.unshift({ name: 'provisioner', close: () => ports.target.close() });
    const worker = await ports.target.provision(workerResources(compiled.runtime), { deadlineMs: this.deadline, signal: this.abort.signal });
    if (this.abort.signal.aborted) throw Error('Launch deadline expired');
    return worker;
  }

  private async checkout(worker: Worker, base: string | undefined): Promise<ReturnType<typeof planSetup>> {
    this.report.phase = 'checkout';
    const checkout = await this.request.ports.source.checkout(base);
    try {
      await worker.load(checkout.directory);
      return planSetup(this.request.compiled.configuration.environment, checkout.directory);
    } finally {
      await checkout.dispose();
    }
  }

  private async setup(worker: Worker, plan: NonNullable<ReturnType<typeof planSetup>>): Promise<SetupResult> {
    // Setup ends sealed before the application mints worker credentials.
    this.report.phase = 'setup';
    const remaining = this.deadline - Date.now() - 120_000;
    if (remaining < 60_000) throw Error('Launch deadline expired');
    const setup = { label: plan.label, ...await worker.setup(plan.commands, { timeoutMs: Math.min(plan.timeoutMs, remaining), signal: this.abort.signal }) };
    this.report.setup = setup;
    return setup;
  }

  private assertTimeRemaining(): void {
    if (this.abort.signal.aborted || Date.now() >= this.deadline) throw Error('Launch deadline expired');
  }

  private async openWorkerChannel(worker: Worker): Promise<{ isolation: Isolation; gateway: WorkerGateway }> {
    const { ports } = this.request;
    const { signal } = this.abort;
    this.report.phase = 'credentials';
    const grants = await ports.source.workerGrants();
    this.report.phase = 'network';
    const isolation = await worker.isolate();
    this.cleanup.push({ name: 'network', close: isolation.close });
    this.model = ports.model.open(signal);
    const gateway = await ports.gateway({ address: isolation.address, grants, model: this.model, signal });
    this.gateway = gateway;
    this.cleanup.push({ name: 'gateway', close: gateway.close });
    return { isolation, gateway };
  }

  private async confirm(authorization: Authorization): Promise<Authorization> {
    this.report.phase = 'final-authorization';
    const launch = await this.request.ports.intake.confirm(authorization);
    this.report.finalAuthorization = launch.decision;
    if (!launch.allowed || this.abort.signal.aborted) throw Error('Launch authority changed');
    return launch;
  }

  private async execute(worker: Worker, { launch, base, setup }: {
    launch: Authorization; base: string | undefined; setup: SetupResult | undefined;
  }, { isolation, gateway }: { isolation: Isolation; gateway: WorkerGateway }): Promise<WorkerResult> {
    const { ports, options } = this.request;
    const endpoint = await isolation.connect(gateway.port) ?? gateway.endpoint;
    this.report.phase = 'execution';
    const branch = `${this.names.branchPrefix}/${launch.task.reference}-run-${ports.intake.runId}`;
    const workerResult = await ports.harness.execute(worker, { endpoint, token: gateway.token, task: launch.task, branch,
      ...(base !== undefined ? { base } : {}), delivered: base !== undefined && options.describeChange !== undefined,
      author: ports.source.author, access: ports.source.workerAccess(endpoint), ...(setup ? { setup } : {}),
      timeoutMs: this.deadline - Date.now(), signal: this.abort.signal });
    if (workerResult.branch !== branch) throw Error('Worker reported a different branch');
    this.report.worker = workerResult;
    this.failed = workerResult.exitCode !== 0;
    this.report.status = this.failed ? 'failed' : 'worker-completed';
    return workerResult;
  }

  private async deliver({ branch, base }: { branch: string; base: string }, task: PipelineTask): Promise<void> {
    const { ports, options } = this.request;
    // Verify what reached the code host independently of the worker's report.
    const push = await ports.source.verifyPush(branch, base).catch(() => ({ verified: false as const }));
    this.report.push = push;
    if (!push.verified || !push.commits || !options.describeChange) return;
    if (!ports.source.canDeliver()) {
      this.report.changeRequestError = 'permission';
      return;
    }
    this.report.changeRequest = await ports.source.openChangeRequest({ branch, base, ...options.describeChange(task) }).catch(error => {
      this.report.changeRequestError = 'refused';
      if (error instanceof ChangeRequestRefused) this.report.changeRequestRefusal = { status: error.status, reason: error.reason };
      return undefined;
    });
  }

  private async emit(event: PipelineEvent): Promise<void> {
    await this.request.options.onEvent?.(event).catch(() => undefined);
  }

  private async deny(event: PipelineEvent): Promise<void> {
    this.report.status = 'denied';
    await this.emit(event);
  }

  private async reportFailure(): Promise<void> {
    if (this.report.status === 'denied') return;
    if (this.request.ports.intake.unreachable) await this.deny({ type: 'target-unreachable' });
    else this.report.status = this.abort.signal.aborted ? 'interrupted' : 'failed';
  }

  private async finish(): Promise<void> {
    this.abort.abort();
    clearTimeout(this.timer);
    const results = await closeComponents(this.cleanup);
    this.request.ports.dispose();
    process.removeListener('SIGTERM', this.interrupt);
    process.removeListener('SIGINT', this.interrupt);
    this.report.cleanup = results;
    this.recordUsage();
    if (results.some(result => !result.confirmed)) {
      this.failed = true;
      this.report.status = 'cleanup-unconfirmed';
    }
  }

  private recordUsage(): void {
    const usage = this.model?.snapshot();
    this.report.usage = usage ?? { generationRequests: 0, usageComplete: true };
    this.report.billingMode = usage?.billingMode ?? 'none';
    const transfer = this.gateway?.snapshot();
    this.report.transfer = transfer ?? { requests: 0, transferredBytes: 0 };
    if (usage) this.telemetry.observeModel(() => usage);
    if (this.gateway) this.telemetry.observeGateway(() => transfer);
    this.markIncompleteUsage(usage?.usageComplete);
  }

  private markIncompleteUsage(complete: boolean | undefined): void {
    if (complete === false) {
      this.failed = true;
      this.report.status = 'usage-incomplete';
    }
  }
}

function initialReport({ compiled, ports, options }: PipelineRequest): Record<string, unknown> {
  const { environment, source } = compiled.configuration;
  return { schemaVersion: 2, runId: ports.intake.runId, attempt: ports.intake.attempt, ...options.report,
    deployment: { hosting: environment.hosting.provider, isolation: environment.provider, image: environment.image,
      permissions: source.permissions ?? { contents: 'write' } },
    runtimeArtifactDigest: compiled.runtime.artifactDigest, repository: ports.source.target, artifactDigest: compiled.artifactDigest,
    status: 'failed', cleanup: [], workerResultVerified: false };
}

async function closeComponents(cleanup: CleanupTask[]): Promise<Array<{ component: string; confirmed: boolean }>> {
  const results = [];
  for (const component of cleanup.reverse()) {
    try {
      await component.close();
      results.push({ component: component.name, confirmed: true });
    } catch {
      results.push({ component: component.name, confirmed: false });
    }
  }
  return results;
}
