import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const sample = fileURLToPath(new URL('../../sample/', import.meta.url));
export const withSampleWorkspace = async (body: (root: string, read: (path: string) => string) => Promise<void> | void) => {
  const root = mkdtempSync(join(tmpdir(), 'subagent-handoff-test-'));
  try {
    cpSync(sample, root, { recursive: true });
    await body(root, path => readFileSync(join(root, path), 'utf8'));
  } finally { rmSync(root, { recursive: true, force: true }); }
};
