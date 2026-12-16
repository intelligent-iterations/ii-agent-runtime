import { createExecutionTarget, executionServices, openaiModel, type ExecutionHostOptions } from '@intelligent-iterations/ii-agent-runtime/pipeline';
import type { CompiledFactoryRuntime } from '../runtime.js';
import type { GitHubApi } from '../github/github-api.js';
import type { ActionsIdentity } from '../intake/github-authorization.js';
import type { IssueRequestReader, IssueTriggerOptions } from '../intake/github-issue-intake.js';
import { consumerNames, type ConsumerIdentity } from '../hub/consumer-identity.js';
import { githubIssueIntake, githubServices, githubSourceHost, type GitHubServices } from '../source/github-pipeline.js';
import { codexHarness } from './codex-harness.js';
import { executeCodexWorker } from './codex-worker.js';
import { UnsupportedPipelineTarget, type ExecutionTarget, type Intake, type PipelineOutcome } from './pipeline-ports.js';
import { runPipeline, type RunOptions } from './run-pipeline.js';

/**
 * How the task arrived. A built-in intake adapter, chosen by `kind`, or the consumer's own `Intake` (a chat message, a
 * ticket, a command line), which the pipeline treats exactly like a built-in one.
 */
export type PipelineTrigger =
  | { kind: 'github-issue'; api: GitHubApi;
      /** The workflow run executing in the control repository, where the issue was filed. */
      run: ActionsIdentity; event: unknown;
      /** The policy on the control repository's default branch, compiled for the same target. */
      current: CompiledFactoryRuntime;
      /** The consumer's issue form: which repository and base branch an issue body names. */
      readRequest: IssueRequestReader;
      options: IssueTriggerOptions }
  | { kind: 'custom'; intake: Intake };

export interface FactoryPipelineAdapters {
  github?: Partial<GitHubServices>;
  openModel?: typeof executionServices.codexModelGateway;
  openGateway?: typeof executionServices.openWorkerGateway;
  executeCodex?: typeof executeCodexWorker;
}

export interface PipelineOptions {
  trigger: PipelineTrigger;
  /** Who runs the pipeline: names its task branches, its commits, and any records an adapter keeps. */
  consumer: ConsumerIdentity;
  /** Held only inside the pipeline and dropped when it finishes: the source host's key and the model provider's key. */
  secrets: { codeHostKey: string; modelKey: string };
  /** Control-process tools, credentials and deployment records. These do not select the agent's machine. */
  host: ExecutionHostOptions;
  /** Required for GitHub: an explicit connection to the selected execution environment. Never inferred from host. */
  executionTarget?: ExecutionTarget;
  /** Test seams for the adapters' provider calls. */
  adapters?: FactoryPipelineAdapters;
}

export interface Pipeline { run(runOptions?: RunOptions): Promise<PipelineOutcome> }

/**
 * Composes configured cloud adapters or an explicitly bound execution target. An unknown target, source, harness or
 * trigger fails closed with `UnsupportedPipelineTarget`; control-process location never selects agent placement.
 */
export function createPipeline(compiled: CompiledFactoryRuntime, pipelineOptions: PipelineOptions): Pipeline {
  const settings = compiled.configuration;
  const target = createExecutionTarget(compiled.runtime, pipelineOptions);
  const adapters = pipelineOptions.adapters;
  const github = { ...githubServices, ...adapters?.github };
  const openGateway = adapters?.openGateway ?? executionServices.openWorkerGateway;
  if (!['docker', 'openshell'].includes(settings.environment.provider)) throw new UnsupportedPipelineTarget('environment.provider', settings.environment.provider);
  if (settings.source.provider !== 'github') throw new UnsupportedPipelineTarget('source.provider', settings.source.provider);
  if (settings.harness.name !== 'codex') throw new UnsupportedPipelineTarget('harness.name', settings.harness.name);
  consumerNames(pipelineOptions.consumer);
  const trigger = pipelineOptions.trigger;
  if (trigger.kind !== 'github-issue' && trigger.kind !== 'custom') throw new UnsupportedPipelineTarget('trigger.kind', (trigger as { kind: unknown }).kind);
  let used = false;
  return {
    async run(runOptions = {}) {
      if (used) throw Error('A pipeline runs once');
      used = true;
      let modelKey = pipelineOptions.secrets.modelKey;
      const openModel = adapters?.openModel ?? executionServices.codexModelGateway;
      const source = githubSourceHost(compiled, { consumer: pipelineOptions.consumer, privateKey: pipelineOptions.secrets.codeHostKey,
        scratch: pipelineOptions.host.workParent, executablePath: pipelineOptions.host.executablePath, services: github });
      const intake = trigger.kind === 'custom' ? trigger.intake : githubIssueIntake(compiled, { api: trigger.api, run: trigger.run, event: trigger.event,
        current: trigger.current, source, consumer: pipelineOptions.consumer, readRequest: trigger.readRequest, trigger: trigger.options, services: github });
      return runPipeline(compiled, {
        intake, source, consumer: pipelineOptions.consumer,
        target,
        harness: codexHarness(compiled, {
          executablePath: pipelineOptions.host.executablePath,
          executeCodex: adapters?.executeCodex ?? executeCodexWorker,
        }),
        model: observe => openaiModel(compiled.runtime, { apiKey: () => modelKey,
          services: { codexModelGateway: gatewayOptions => openModel({ ...gatewayOptions, observe }) } }),
        gateway: input => openGateway({ ...input, deniedRequests: input.grants.flatMap(grant =>
          ['', '/'].map(suffix => ({ method: 'POST', path: `/github/${grant.repository}/issues${suffix}` }))) }),
        dispose: () => { modelKey = ''; },
      }, runOptions);
    },
  };
}
