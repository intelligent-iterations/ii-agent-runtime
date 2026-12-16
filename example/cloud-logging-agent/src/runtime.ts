import { runTelemetry } from '@intelligent-iterations/ii-agent-runtime/runtime';
import type { CloudLoggingSettings } from './cloud-logging-settings.js';

export type CloudLoggingScope = Pick<CloudLoggingSettings, 'project' | 'resourceType' | 'resource' | 'logView'>;
export type CloudLoggingRuntimeOptions = CloudLoggingScope & Pick<CloudLoggingSettings, 'image' | 'model'> & { telemetryFile?: string; history?: string };

/**
 * A Codex agent that can read errors for one Cloud Run service or Cloud Function.
 * The caller supplies the settings. The CLI reads them from config.json by default.
 */
export function cloudLoggingRuntime(runtimeOptions: CloudLoggingRuntimeOptions) {
  const { project, resourceType, resource, logView, image, model, telemetryFile, history } = runtimeOptions;
  return {
    name: 'cloud-logging',

    // One JSONL summary line per run, and the run's journal in the history directory the console reads.
    telemetry: runTelemetry({ file: telemetryFile, history }),

    sandbox: {
      image,
      cpu: 1,
      memoryMiB: 2_048,
      timeoutSeconds: 900,
    },

    codex: {
      model,
      budget: {
        maxModelRequests: 12,
        maxInputTokensPerRequest: 64_000,
        maxOutputTokensPerRequest: 4_000,
        maxModelCostMicrousdPerRun: 2_000_000,
      },
    },

    tools: {
      cloudLoggingErrors: {
        project,
        resourceType,
        resource,
        logView,
      },
    },
  } as const;
}

export type AgentRuntime = ReturnType<typeof cloudLoggingRuntime>;
