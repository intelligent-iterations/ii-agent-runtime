import { compileConfiguration as compileRuntime, canonicalJson, digest, ConfigurationError, runTelemetry,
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

/**
 * Where each run is recorded: a JSONL summary line, a journal in the run history directory the console reads, and,
 * with collector settings (the standard OTEL_EXPORTER_OTLP_* variables), that journal sent to an OpenTelemetry collector.
 */
export interface FactoryTelemetry {
  file?: string | undefined;
  history?: string | false | undefined;
  collector?: Readonly<Record<string, string | undefined>> | undefined;
}

/** Bind the example's launch policy and telemetry to its runtime definition. */
export function compileFactoryRuntime(rawConfiguration: unknown, telemetry: FactoryTelemetry = {}): CompiledFactoryRuntime {
  const { runtime, configuration: workerConfiguration } = compileFactoryConfiguration(rawConfiguration);
  const { launchPolicy } = workerConfiguration;
  if (!launchPolicy) throw new ConfigurationError('SCHEMA', { pointer: '/launchPolicy' });
  const configuration = { ...workerConfiguration, launchPolicy };
  const canonical = canonicalJson(configuration);
  const { revision: _revision, ...semantic } = configuration;
  const { collector, ...destinations } = telemetry;
  // The Factory's agent is its Codex harness, and its model service is OpenAI's.
  const otlp = collector && { env: collector, harnessName: configuration.harness.name, modelProvider: 'openai' };
  return { configuration, runtime, telemetry: runTelemetry({ ...destinations, ...(otlp ? { otlp } : {}) }), canonical,
    setupDigest: digest(canonicalJson(semantic)), artifactDigest: digest(canonical) };
}
