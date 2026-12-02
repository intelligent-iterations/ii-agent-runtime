import { readFileSync, realpathSync, statSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { defineTool, type ToolOperation } from '@intelligent-iterations/ii-agent-runtime/runtime';

export const READ_HOST_FILE_SUBJECT = 'quickstart-agent';
const MAX_FILE_BYTES = 65_536;

/** Reads one file under `directory` on the trusted host. The grant decides which paths the agent may name. */
export function readHostFileTool(directory: string) {
  const root = realpathSync(resolve(directory));
  const operation: ToolOperation = {
    provider: 'host-files',
    id: 'file.read',
    description: 'Read one text file from the host directory. Supply path, relative to that directory.',
    resourceFields: ['path'],
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['path'],
      properties: { path: { type: 'string', pattern: '^[A-Za-z0-9._/-]{1,200}$' } },
    },
    execute: async input => ({ path: input.path, content: readUnder(root, String(input.path)) }),
  };
  return defineTool({
    name: 'readHostFile',
    operation,
    credential: { provider: 'host-files', resource: 'files', key: 'gateway', assignment: READ_HOST_FILE_SUBJECT },
  });
}

function readUnder(root: string, relativePath: string): string {
  const file = realpathSync(resolve(root, relativePath));
  if (!file.startsWith(root + sep)) throw Error('That path is outside the host directory');
  if (statSync(file).size > MAX_FILE_BYTES) throw Error('That file is larger than 64 KiB');
  return readFileSync(file, 'utf8');
}
