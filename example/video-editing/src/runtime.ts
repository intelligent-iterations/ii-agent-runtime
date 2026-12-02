import type { WorkerResources } from '@intelligent-iterations/ii-agent-runtime/pipeline';
import { telemetryToFile } from '@intelligent-iterations/ii-agent-runtime/runtime';
import type { VideoRenderSettings } from './video-render-settings.js';

export type VideoWorkerRole = 'renderer' | 'validator';

/** Both offline workers use the same image and resource limits. */
export function defineVideoRuntime(settings: VideoRenderSettings, telemetryFile?: string) {
  const { image, cpu, memoryMiB, diskGiB, timeoutSeconds } = settings;
  const worker: Omit<WorkerResources, 'configurationDigest'> = {
    image, cpu, memoryMiB, diskGiB, timeoutSeconds,
  };
  return { name: 'video-editing', worker, workspaceHelperImage: settings.workspaceHelperImage ?? image,
    telemetry: telemetryToFile(telemetryFile) };
}
