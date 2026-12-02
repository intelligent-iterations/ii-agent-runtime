import type { ToolOperation, ToolOperationDefinition } from '../tool-session.js';
import { gcpComputeDefinitions } from './gcp-compute-definition.js';
import { providerJson, type ProviderToolTransport } from '../provider-http.js';

/** Bounded Compute operations; no caller-selected URL, headers, method, or raw credential. */
export function gcpCompute(transport: ProviderToolTransport = {}) {
  const definitions = gcpComputeDefinitions();
  const bind = (definition: ToolOperationDefinition, method: 'GET' | 'DELETE', instance: boolean): ToolOperation => ({
    ...definition,
    execute: (input, credential, context) => {
      const path = `/compute/v1/projects/${encodeURIComponent(String(input.project))}/zones/${encodeURIComponent(String(input.zone))}/instances` +
        (instance ? `/${encodeURIComponent(String(input.instance))}` : '');
      return providerJson({ url: new URL(path, 'https://compute.googleapis.com'), ...transport, method }, credential, context);
    },
  });
  return {
    listInstances: bind(definitions.listInstances, 'GET', false),
    getInstance: bind(definitions.getInstance, 'GET', true),
    deleteInstance: bind(definitions.deleteInstance, 'DELETE', true),
  };
}
