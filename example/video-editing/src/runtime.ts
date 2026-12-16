import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { WorkerResources } from '@intelligent-iterations/ii-agent-runtime/pipeline';
import { runTelemetry, type RunTelemetryContext } from '@intelligent-iterations/ii-agent-runtime/runtime';
import type { VideoRenderSettings } from './video-render-settings.js';

export type VideoWorkerRole = 'renderer' | 'validator';

/** Both offline workers use the same image and resource limits. */
export function defineVideoRuntime(settings: VideoRenderSettings, telemetry: { file?: string; history?: string | false } = {}) {
  const { image, cpu, memoryMiB, diskGiB, timeoutSeconds } = settings;
  const worker: Omit<WorkerResources, 'configurationDigest'> = {
    image, cpu, memoryMiB, diskGiB, timeoutSeconds,
  };
  return { name: 'video-editing', worker, workspaceHelperImage: settings.workspaceHelperImage ?? image,
    telemetry: runTelemetry(telemetry) };
}

/** What a run's journal says about it: the worker limits, and a digest of the settings without your local folders. */
export function videoRunContext(settings: VideoRenderSettings, signal?: AbortSignal): RunTelemetryContext {
  const { name, worker: { image, cpu, memoryMiB, timeoutSeconds } } = defineVideoRuntime(settings);
  const { project: _project, output: _output, ...configuration } = settings;
  return { runtime: name, worker: { image, cpu, memoryMiB, timeoutSeconds }, configuration, ...(signal ? { signal } : {}) };
}

/** This example's package folder, from src/ or dist/src/ alike. Its run history is kept by this folder by default. */
export function packageRoot(): string {
  let directory = dirname(fileURLToPath(import.meta.url));
  while (!existsSync(join(directory, 'package.json')) && dirname(directory) !== directory) directory = dirname(directory);
  return directory;
}
