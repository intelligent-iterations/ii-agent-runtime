import type { CompiledConfiguration } from '../configuration/runtime-configuration.js';
import type { RunDescription } from '../telemetry/automatic-run.js';
import { turnsHistoryOff } from '../telemetry/run-journal.js';
import { cloudTarget } from './remote/cloud-target.js';
import { UnsupportedPipelineTarget, type ExecutionTarget, type WorkerResources } from './execution-target.js';
import { recordedTarget } from './recorded-target.js';

export interface ExecutionHostOptions {
  /** Directory on the control host that holds per-run deployment files. */
  workParent: string;
  executablePath: string;
  cloudEnvironment?: Record<string, string>;
}
export type ExecutionTargetOptions =
  | { host: ExecutionHostOptions; executionTarget?: ExecutionTarget }
  | { host?: ExecutionHostOptions; executionTarget: ExecutionTarget };

/**
 * Select agent infrastructure explicitly; control-process location never selects execution. A run the target opens itself
 * carries the configuration's ID, harness and limits. With `history: false` in the configuration it opens none.
 */
export function createExecutionTarget(compiled: CompiledConfiguration, targetOptions: ExecutionTargetOptions): ExecutionTarget {
  const environment = compiled.configuration.environment;
  const run = { describe: (resources: WorkerResources) => configuredRun(compiled, resources), historyOff: turnsHistoryOff(compiled.configuration) };
  if (!environment.hosting) throw new UnsupportedPipelineTarget('environment.hosting', 'missing');
  if (!['docker', 'openshell'].includes(environment.provider)) throw new UnsupportedPipelineTarget('environment.provider', environment.provider);
  if (environment.hosting.provider === 'github') {
    if (!targetOptions.executionTarget) throw new UnsupportedPipelineTarget('executionTarget', 'GitHub deployment requires an explicit target');
    return recordedTarget(targetOptions.executionTarget, { placement: { hosting: 'github', isolation: environment.provider }, ...run });
  }
  if (targetOptions.executionTarget) throw new UnsupportedPipelineTarget('executionTarget', 'cannot override the configured cloud deployment');
  const host = targetOptions.host;
  if (!host) throw new UnsupportedPipelineTarget('host', 'cloud deployment requires control-process options');
  return recordedTarget(cloudTarget({ hosting: environment.hosting, isolation: environment.provider, parent: host.workParent,
    executablePath: host.executablePath, environment: host.cloudEnvironment ?? {} }), run);
}

function configuredRun({ configuration }: CompiledConfiguration, worker: WorkerResources): RunDescription {
  return { metadata: { runtime: configuration.id, harness: configuration.harness, worker, limits: configuration.limits }, configuration };
}
