import type { CompiledConfiguration } from '../../configuration/runtime-configuration.js';
import type { ModelProvider } from '../model-session.js';
import type { codexModelGateway } from './codex-model-gateway.js';

/** OpenAI's Responses API behind the run's request, token and spend limits. The key never reaches the worker. */
export function openaiModel(compiled: CompiledConfiguration, options: { apiKey: () => string; services: { codexModelGateway: typeof codexModelGateway } }): ModelProvider {
  const runtimeConfiguration = compiled.configuration;
  return { open: signal => options.services.codexModelGateway({ model: runtimeConfiguration.harness.model, apiKey: options.apiKey, limits: runtimeConfiguration.limits, signal }) };
}
