import { compileConfiguration as compileRuntime, canonicalJson, digest, ConfigurationError, telemetryToFile,
  type RuntimeConfiguration, type CompiledConfiguration, type RunTelemetry
} from '@intelligent-iterations/ii-agent-runtime/runtime';
import { isLaunchPolicy, type LaunchPolicy } from './intake/launch-policy.js';
import { compileGitHubSourceSettings, type GitHubSourceSettings } from './source/github-source-settings.js';

type FactoryWorkerSettings = RuntimeConfiguration & { source: GitHubSourceSettings };
export type FactoryRuntimeSettings = FactoryWorkerSettings & { launchPolicy: LaunchPolicy };

export interface CompiledFactoryRuntime {
  configuration: FactoryRuntimeSettings;
  /** Only this artifact is passed to runtime infrastructure adapters. */
  runtime: CompiledConfiguration;
  telemetry: RunTelemetry;
  canonical: string;
  setupDigest: string;
  artifactDigest: string;
}

/** Compile the example's settings and project the infrastructure inputs the SDK consumes. */
export function compileFactoryConfiguration(rawConfiguration: unknown) {
  const configurationDocument = JSON.parse(canonicalJson(rawConfiguration));
  if (!configurationDocument || typeof configurationDocument !== 'object' || Array.isArray(configurationDocument)) {
    throw new ConfigurationError('SCHEMA');
  }
  const { source: rawSource, launchPolicy, ...infrastructure } = configurationDocument;
  if (launchPolicy !== undefined && !isLaunchPolicy(launchPolicy)) throw new ConfigurationError('SCHEMA', { pointer: '/launchPolicy' });
  const source = compileGitHubSourceSettings(rawSource);
  const runtime = compileRuntime(infrastructure);
  const configuration: FactoryWorkerSettings & { launchPolicy?: LaunchPolicy } = {
    ...runtime.configuration, source, ...(launchPolicy === undefined ? {} : { launchPolicy }),
  };
  return { runtime, configuration };
}

/** Bind the example's launch policy and telemetry to its runtime definition. */
export function compileFactoryRuntime(rawConfiguration: unknown, telemetryFile?: string): CompiledFactoryRuntime {
  const { runtime, configuration: workerConfiguration } = compileFactoryConfiguration(rawConfiguration);
  const { launchPolicy } = workerConfiguration;
  if (!launchPolicy) throw new ConfigurationError('SCHEMA', { pointer: '/launchPolicy' });
  const configuration = { ...workerConfiguration, launchPolicy };
  const canonical = canonicalJson(configuration);
  const { revision: _revision, ...semantic } = configuration;
  return { configuration, runtime, telemetry: telemetryToFile(telemetryFile), canonical,
    setupDigest: digest(canonicalJson(semantic)), artifactDigest: digest(canonical) };
}
