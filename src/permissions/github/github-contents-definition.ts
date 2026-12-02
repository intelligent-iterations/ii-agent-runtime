import type { ToolOperationDefinition } from '../tool-session.js';
import { nameSchema, operationSchema } from '../tool-input-schema.js';

export function githubContentsDefinitions() {
  const resourceInputs = {
    repository: { type: 'string', pattern: '^[a-zA-Z0-9-]+/[a-zA-Z0-9_.-]+$', maxLength: 256 },
    branch: { type: 'string', pattern: '^[a-zA-Z0-9][a-zA-Z0-9._/-]*$', maxLength: 255 },
    path: { type: 'string', pattern: '^[a-zA-Z0-9._/-]+$', maxLength: 1024 },
  };
  return {
    read: {
      provider: 'github',
      id: 'contents.read',
      description: 'Read a repository file on a selected branch',
      resourceFields: ['repository', 'branch', 'path'],
      inputSchema: operationSchema({ ...resourceInputs }),
    },
    write: {
      provider: 'github',
      id: 'contents.write',
      description: 'Create or update one repository file on a selected branch',
      resourceFields: ['repository', 'branch', 'path'],
      inputSchema: operationSchema({
        ...resourceInputs,
        content: { type: 'string', maxLength: 524288, pattern: '^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$' },
        message: { type: 'string', minLength: 1, maxLength: 1024 },
        sha: { ...nameSchema, pattern: '^[a-f0-9]{40}$' },
      }, ['repository', 'branch', 'path', 'content', 'message']),
    },
  } satisfies Record<'read' | 'write', ToolOperationDefinition>;
}
