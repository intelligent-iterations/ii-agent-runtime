import type { ToolOperationDefinition } from '@intelligent-iterations/ii-agent-runtime/runtime';

export interface WorkspaceToolDefinition {
  name: string;
  operation: ToolOperationDefinition;
}

export const MAX_WORKSPACE_FILE_BYTES = 200_000;
export const WORKSPACE_PATH_PATTERN = '^[A-Za-z0-9_@][A-Za-z0-9_./@-]{0,511}$';
export const projectInput = { type: 'string', minLength: 1, maxLength: 214 };
export const workspacePathInput = { type: 'string', minLength: 1, maxLength: 512, pattern: WORKSPACE_PATH_PATTERN };

export function workspaceToolInputs(properties: Record<string, unknown>) {
  return { type: 'object', additionalProperties: false, required: Object.keys(properties), properties };
}
