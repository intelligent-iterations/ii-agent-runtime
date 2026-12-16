import { readFileSync, realpathSync, statSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { defineTool } from '@intelligent-iterations/ii-agent-runtime/runtime';

export const READ_HOST_FILE_SUBJECT = 'quickstart-agent';
const MAX_FILE_BYTES = 65_536;

/** Reads one file under `directory` on the trusted host. The grant decides which paths the agent may name. */
export function readHostFileTool(directory) {
  const root = realpathSync(resolve(directory));
  const operation = {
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

/** File names that usually hold secrets. The check reads names only, never contents. */
const SECRET_NAME = /(^|\/)(\.env|id_rsa|id_ed25519)|\.(pem|key|p12)$|credential|secret|password|token/i;

/**
 * Checks what the grant reaches before the run starts: every granted path is a readable file inside `directory`,
 * and no granted path looks like a secret. Admission refuses the run while either check has a finding.
 */
export function hostFilesInspector(directory) {
  const root = realpathSync(resolve(directory));
  return {
    provider: 'host-files',
    checks: ['host-files.granted-paths', 'host-files.secret-names'],
    inspect: async ({ subject, tools, grants }) => {
      const names = tools.filter(tool => tool.provider === 'host-files').map(tool => tool.name);
      const paths = [...new Set(grants.filter(grant => names.includes(grant.tool)).flatMap(grant => grant.resources.path ?? []))].map(String);
      const observedAt = Date.now();
      const evidence = paths.map(path => ({ source: 'host-files directory', observedAt, resource: `host-files:${path}` }));
      const check = (id, failing, { clear, finding, severity, limitation }) => ({
        id, provider: 'host-files', tools: names, evidence, limitations: [limitation],
        status: !paths.length ? 'not-applicable' : failing.length ? 'finding' : 'clear',
        severity: failing.length ? severity : 'info',
        summary: failing.length ? `${finding}: ${failing.join(', ')}` : clear,
        path: failing.length ? [subject, ...names, ...failing] : [],
      });
      return [
        check('host-files.granted-paths', paths.filter(path => !readableUnder(root, path)), {
          clear: 'Every granted path is a readable file inside the host directory',
          finding: 'Granted paths the tool cannot read',
          severity: 'warning',
          limitation: 'Reads file names and sizes, never contents. A path is unreadable when it is missing, leaves the host directory or is over 64 KiB.',
        }),
        check('host-files.secret-names', paths.filter(path => SECRET_NAME.test(path)), {
          clear: 'No granted path looks like a secret',
          finding: 'Granted paths that look like secrets',
          severity: 'high',
          limitation: 'Matches file names only: .env, private keys, and names containing secret, credential, password or token. A secret under an ordinary name is not detected.',
        }),
      ];
    },
  };
}

function readUnder(root, relativePath) {
  const file = realpathSync(resolve(root, relativePath));
  if (!file.startsWith(root + sep)) throw Error('That path is outside the host directory');
  if (statSync(file).size > MAX_FILE_BYTES) throw Error('That file is larger than 64 KiB');
  return readFileSync(file, 'utf8');
}

function readableUnder(root, relativePath) {
  try {
    const file = realpathSync(resolve(root, relativePath));
    const stats = statSync(file);
    return file.startsWith(root + sep) && stats.isFile() && stats.size <= MAX_FILE_BYTES;
  } catch {
    return false;
  }
}
