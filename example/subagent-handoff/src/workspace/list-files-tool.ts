import { projectInput, workspaceToolInputs, type WorkspaceToolDefinition } from './workspace-tool-definition.js';

export const listFilesTool = {
  name: 'list-files',
  operation: {
    provider: 'workspace',
    id: 'workspace.list',
    description: 'List the project files (relative paths). Dependency and build folders are omitted.',
    resourceFields: ['project'],
    inputSchema: workspaceToolInputs({ project: projectInput }),
  },
} as const satisfies WorkspaceToolDefinition;
