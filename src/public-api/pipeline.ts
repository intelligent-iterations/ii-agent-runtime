export * from '../execution/execution-target.js';
export type { ModelProvider, ModelSession } from '../model-access/model-session.js';
export type { RepositoryGrant } from '../gateway/worker-gateway.js';
export { workerResources } from '../execution/worker-resources.js';
// Explicit adapter construction for consumers that bind an already provisioned execution environment.
export { dockerTofuTarget, type DockerTargetOptions, type DockerWorkerOperations } from '../execution/docker/docker-tofu-target.js';
export { openshellTarget, type OpenShellHost } from '../execution/openshell/openshell-target.js';
export { executionServices } from '../execution/execution-services.js';

export { createExecutionTarget, type ExecutionHostOptions, type ExecutionTargetOptions } from '../execution/create-execution-target.js';
export { openaiModel } from '../model-access/openai/openai-model.js';
export type { ExecutionServices } from '../execution/execution-services.js';
export { runTrustedProcess, type ProcessRunner, type ProcessRequest } from '../execution/host-process/trusted-process.js';
export { openWorkerStdioEndpoint, type WorkerStdioEndpoint } from '../execution/stdio-endpoint.js';
export { openTrustedProcess, type ProcessSessionRequest } from '../execution/host-process/trusted-process-session.js';
export type { DockerTargetCheckpoint, DockerTargetReference } from '../execution/docker/docker-retained-state.js';
export { recoverDockerTarget } from '../execution/docker/docker-target-recovery.js';
