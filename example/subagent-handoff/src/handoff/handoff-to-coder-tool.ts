import { projectInput, workspacePathInput, workspaceToolInputs, type WorkspaceToolDefinition } from '../workspace/workspace-tool-definition.js';

export const HANDOFF_EVENT = 'handoff.task.created';

export const handoffToCoderTool = {
  name: 'handoff-to-coder',
  operation: {
    provider: 'handoff',
    id: 'handoff.create-task',
    description: 'Hand the fix to the coding agent: a one-line summary, a precise plan, and the exact files it should edit.',
    resourceFields: ['project'],
    inputSchema: workspaceToolInputs({
      project: projectInput,
      summary: { type: 'string', minLength: 1, maxLength: 500 },
      plan: { type: 'string', minLength: 1, maxLength: 8000 },
      files: { type: 'array', minItems: 1, maxItems: 16, uniqueItems: true, items: workspacePathInput },
    }),
  },
} as const satisfies WorkspaceToolDefinition;
