import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { admitToolSession, createGrant, createToolSession, preflightTools } from '@intelligent-iterations/ii-agent-runtime/runtime';
import { READ_HOST_FILE_SUBJECT, hostFilesInspector, readHostFileTool } from './read-host-file-tool.js';
import { quickstartRuntime } from './runtime.js';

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

/** Preflights a session that grants `granted`, as the gateway does, and says whether admission passed. */
async function preflight(directory: string, granted: string[]) {
  const session = sessionFor(directory, granted);
  const report = await preflightTools(session, { record: false, inspectors: [hostFilesInspector(directory)], signal: new AbortController().signal });
  const statuses = Object.fromEntries(report.checks.map(check => [check.id, check.status]));
  try {
    admitToolSession(session, report);
    return { report, statuses, admitted: true };
  } catch {
    return { report, statuses, admitted: false };
  }
}

test('the host-files inspector clears the starter grant and admission requires both of its checks', async () => {
  const { report, statuses, admitted } = await preflight(quickstartRuntime.tool.directory, ['welcome.txt']);
  assert.deepEqual(statuses, { 'host-files.granted-paths': 'clear', 'host-files.secret-names': 'clear' });
  assert.equal(report.coverage, 'supported-checks-complete');
  assert.deepEqual(report.checks[0]!.evidence.map(item => item.resource), ['host-files:welcome.txt']);
  assert.equal(admitted, true);
  // The README's experiment: granting private-notes.txt passes preflight, and the gateway then allows the read.
  assert.equal((await preflight(quickstartRuntime.tool.directory, ['welcome.txt', 'private-notes.txt'])).admitted, true);
});

test('the host-files inspector refuses a grant that names a secret-looking file or a path the tool cannot read', async () => {
  const parent = mkdtempSync(join(tmpdir(), 'quickstart-inspector-'));
  try {
    const directory = join(parent, 'files');
    mkdirSync(directory);
    writeFileSync(join(directory, 'a.txt'), 'granted');
    writeFileSync(join(directory, '.env'), 'KEY=value');
    writeFileSync(join(parent, 'outside.txt'), 'outside');
    symlinkSync(join(parent, 'outside.txt'), join(directory, 'link.txt'));

    const secret = await preflight(directory, ['a.txt', '.env']);
    assert.deepEqual(secret.statuses, { 'host-files.granted-paths': 'clear', 'host-files.secret-names': 'finding' });
    assert.equal(secret.report.checks[1]!.severity, 'high');
    assert.match(secret.report.checks[1]!.summary, /: \.env$/);
    assert.equal(secret.admitted, false);

    const unreadable = await preflight(directory, ['a.txt', 'missing.txt', 'link.txt']);
    assert.deepEqual(unreadable.statuses, { 'host-files.granted-paths': 'finding', 'host-files.secret-names': 'clear' });
    assert.match(unreadable.report.checks[0]!.summary, /: missing\.txt, link\.txt$/);
    assert.equal(unreadable.admitted, false);
  } finally { rmSync(parent, { recursive: true, force: true }); }
});
