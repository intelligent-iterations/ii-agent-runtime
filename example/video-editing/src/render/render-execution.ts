import { dockerTofuTarget, executionServices, type DockerTargetCheckpoint, type WorkerResources } from '@intelligent-iterations/ii-agent-runtime/pipeline';
import { digest } from '@intelligent-iterations/ii-agent-runtime/runtime';
import type { VideoRenderSettings } from '../video-render-settings.js';
import type { stageInput } from './stage-render-input.js';
import { defineVideoRuntime, type VideoWorkerRole } from '../runtime.js';

export type TargetFactory = typeof dockerTofuTarget;

interface RenderExecutionOptions {
  settings: VideoRenderSettings;
  runtimeStateDirectory: string;
  inputs: Awaited<ReturnType<typeof stageInput>>;
  checkpoint: (value: DockerTargetCheckpoint) => Promise<void>;
}

export function createRenderExecution(executionOptions: RenderExecutionOptions, targetFactory: TargetFactory = dockerTofuTarget) {
  const { settings, runtimeStateDirectory, inputs, checkpoint } = executionOptions;
  return {
    createTarget: () => targetFactory({
      parent: runtimeStateDirectory,
      executablePath: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
      services: executionServices,
      workspaceHelperImage: defineVideoRuntime(settings).workspaceHelperImage,
      checkpoint,
    }),
    resourcesFor(role: VideoWorkerRole): WorkerResources {
      return {
        ...defineVideoRuntime(settings).worker,
        configurationDigest: digest(JSON.stringify({ role, configuration: settings, inputs })),
      };
    },
  };
}
