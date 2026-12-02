import type { CompiledConfiguration } from '../configuration/runtime-configuration.js';
import { cloudTarget } from './remote/cloud-target.js';
import { UnsupportedPipelineTarget, type ExecutionTarget } from './execution-target.js';

export interface ExecutionHostOptions {
  /** Directory on the control host that holds per-run deployment files. */
  workParent: string;
  executablePath: string;
  cloudEnvironment?: Record<string, string>;
}
export type ExecutionTargetOptions =
  | { host: ExecutionHostOptions; executionTarget?: ExecutionTarget }
  | { host?: ExecutionHostOptions; executionTarget: ExecutionTarget };

/** Select agent infrastructure explicitly; control-process location never selects execution. */
export function createExecutionTarget(compiled: CompiledConfiguration, targetOptions: ExecutionTargetOptions): ExecutionTarget {
  const environment = compiled.configuration.environment;
  if (!environment.hosting) throw new UnsupportedPipelineTarget('environment.hosting', 'missing');
  if (!['docker', 'openshell'].includes(environment.provider)) throw new UnsupportedPipelineTarget('environment.provider', environment.provider);
  if (environment.hosting.provider === 'github') {
    if (!targetOptions.executionTarget) throw new UnsupportedPipelineTarget('executionTarget', 'GitHub deployment requires an explicit target');
    return targetOptions.executionTarget;
  }
  if (targetOptions.executionTarget) throw new UnsupportedPipelineTarget('executionTarget', 'cannot override the configured cloud deployment');
  const host = targetOptions.host;
  if (!host) throw new UnsupportedPipelineTarget('host', 'cloud deployment requires control-process options');
  return cloudTarget({ hosting: environment.hosting, isolation: environment.provider, parent: host.workParent,
    executablePath: host.executablePath, environment: host.cloudEnvironment ?? {} });
}
