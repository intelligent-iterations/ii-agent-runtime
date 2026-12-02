import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createGrant, createToolSession } from '@intelligent-iterations/ii-agent-runtime/runtime';
import { READ_HOST_FILE_SUBJECT, readHostFileTool } from './read-host-file-tool.js';

function sessionFor(directory: string, granted: string[]) {
  const tool = readHostFileTool(directory);
  return createToolSession({
    subject: READ_HOST_FILE_SUBJECT, tools: [tool],
    grants: [createGrant({ subject: READ_HOST_FILE_SUBJECT, tool, resources: { path: granted } })],
    context: { executionId: 'test', attemptId: '1', inputDigest: 'test', deadlineMs: Date.now() + 60_000, signal: new AbortController().signal },
    resolveCredential: async () => ({ values: { access: 'secret-value' }, expiresAt: Date.now() + 60_000 }),
  });
}

test('reads a granted file, refuses others and refuses paths that escape the directory', async () => {
  const parent = mkdtempSync(join(tmpdir(), 'quickstart-tool-'));
  try {
    const directory = join(parent, 'files');
    mkdirSync(directory);
    writeFileSync(join(directory, 'a.txt'), 'granted');
    writeFileSync(join(directory, 'b.txt'), 'not granted');
    writeFileSync(join(parent, 'outside.txt'), 'outside');
    symlinkSync(join(parent, 'outside.txt'), join(directory, 'link.txt'));
    const session = sessionFor(directory, ['a.txt', 'link.txt']);
    assert.deepEqual(await session.invoke('readHostFile', { path: 'a.txt' }), { path: 'a.txt', content: 'granted' });
    await assert.rejects(session.invoke('readHostFile', { path: 'b.txt' }), { code: 'TOOL_DENIED' });
    await assert.rejects(session.invoke('readHostFile', { path: 'link.txt' }), { code: 'TOOL_EXECUTION_FAILED' });
    await assert.rejects(session.invoke('readHostFile', { path: 'a.txt', extra: 1 }), { code: 'TOOL_INVALID_INPUT' });
  } finally { rmSync(parent, { recursive: true, force: true }); }
});
