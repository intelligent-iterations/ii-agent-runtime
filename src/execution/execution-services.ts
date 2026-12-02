import { openTofuWorker } from './docker/docker-worker-provisioning.js';
import { isolateWorkerNetwork } from './docker/docker-worker-network.js';
import { loadWorkerSource, runWorkerSetup } from './docker/docker-worker-setup.js';
import { openWorkerGateway } from '../gateway/worker-gateway.js';
import { codexModelGateway } from '../model-access/openai/codex-model-gateway.js';

/** Default provider operations and the existing dependency-injection contract. */
export const executionServices = { openTofuWorker, isolateWorkerNetwork, openWorkerGateway, codexModelGateway, loadWorkerSource, runWorkerSetup };
export type ExecutionServices = typeof executionServices;
