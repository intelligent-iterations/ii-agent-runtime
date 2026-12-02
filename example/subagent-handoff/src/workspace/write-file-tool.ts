import { MAX_WORKSPACE_FILE_BYTES, projectInput, workspacePathInput, workspaceToolInputs, type WorkspaceToolDefinition } from './workspace-tool-definition.js';

export const writeFileTool = {
  name: 'write-file',
  operation: {
    provider: 'workspace',
    id: 'workspace.write',
    description: 'Replace one project file with the complete new content.',
    resourceFields: ['project', 'path'],
    inputSchema: workspaceToolInputs({ project: projectInput, path: workspacePathInput, content: { type: 'string', maxLength: MAX_WORKSPACE_FILE_BYTES } }),
  },
} as const satisfies WorkspaceToolDefinition;
