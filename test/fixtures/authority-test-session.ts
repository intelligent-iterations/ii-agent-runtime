import { createGrant, createToolSession, defineTool } from '../../src/permissions/tool-session.js';
import type { PreflightInput } from '../../src/permissions/tool-preflight.js';

export function authorityTestSession(provider: string, operations: string[], resources: Record<string, string[]>) {
  const tools = operations.map((id, operationIndex) => defineTool({ name: `tool-${operationIndex}`,
    credential: { provider, resource: 'test', key: 'test', assignment: 'agent:test' },
    operation: { provider, id, description: id, resourceFields: Object.keys(resources),
      inputSchema: { type: 'object', additionalProperties: false, required: Object.keys(resources),
        properties: Object.fromEntries(Object.keys(resources).map(field => [field, { type: 'string' }])) },
      execute: async () => ({}) } }));
  const signal = new AbortController().signal;
  const session = createToolSession({ subject: 'agent:test', tools,
    grants: tools.map(tool => createGrant({ subject: 'agent:test', tool, resources })),
    context: { executionId: 'test', attemptId: 'test', inputDigest: 'test', deadlineMs: Date.now() + 60000, signal },
    resolveCredential: async () => { throw Error('Backing key must not be resolved'); } });
  const inspectionInput: PreflightInput = { subject: session.subject, tools: session.tools, grants: session.grants, now: Date.now(), signal };
  return { session, input: inspectionInput };
}
