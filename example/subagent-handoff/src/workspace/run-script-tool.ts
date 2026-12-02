import { projectInput, workspaceToolInputs, type WorkspaceToolDefinition } from './workspace-tool-definition.js';

export const runScriptTool = {
  name: 'run-script',
  operation: {
    provider: 'workspace',
    id: 'workspace.npm-run',
    description: 'Run one npm script from the project package.json and return its exit code and output tail.',
    resourceFields: ['project'],
    inputSchema: workspaceToolInputs({ project: projectInput, script: { type: 'string', minLength: 1, maxLength: 64, pattern: '^[A-Za-z0-9:_-]+$' } }),
  },
} as const satisfies WorkspaceToolDefinition;
