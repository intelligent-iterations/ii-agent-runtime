import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createGrant, createToolSession, defineTool, type ToolOperation } from '../permissions/tool-session.js';
import { admitToolSession, preflightTools } from '../permissions/tool-preflight.js';
import { recordExecutionPlacement, runContextEvents } from './run-context.js';
import { beginRunJournal, readRunHistory } from './run-journal.js';

const operation: ToolOperation = {
  provider: 'files', id: 'files.read', description: 'Read one file.', resourceFields: ['path'],
  inputSchema: { type: 'object', additionalProperties: false, required: ['path'], properties: { path: { type: 'string' } } },
  execute: async () => 'contents',
};

function readerJournal(directory: string) {
  const metadata = { runtime: 'reader', harness: { version: '1', model: 'm' }, worker: { image: 'i', cpu: 1, memoryMiB: 512, timeoutSeconds: 60 } };
  const journal = beginRunJournal({ directory, metadata, configuration: { id: 'reader' } });
  assert.ok(journal);
  return journal;
}

function readerSession() {
  const tool = defineTool({ name: 'readFile', operation, credential: { provider: 'files', resource: 'host', key: 'token', assignment: 'FILES_TOKEN' } });
  return createToolSession({
    subject: 'reader', tools: [tool], grants: [createGrant({ subject: 'reader', tool, resources: { path: ['a.txt'] } })],
    context: { executionId: 'e', attemptId: '1', inputDigest: 'd', deadlineMs: Date.now() + 60_000, signal: new AbortController().signal },
    resolveCredential: async () => ({ values: { token: 'secret-value' }, expiresAt: Date.now() + 60_000 }),
  });
}

function eventsOf(journal: { runId: string; finish: (status: 'succeeded') => void }, directory: string) {
  journal.finish('succeeded');
  return new Map(readRunHistory(journal.runId, directory)?.events.map(event => [event.type, event.data]));
}

test('preflight and admission record the report and the admitted scopes into the run journal, without credential values', async testContext => {
  const directory = mkdtempSync(join(tmpdir(), 'run-context-'));
  testContext.after(() => rmSync(directory, { recursive: true, force: true }));
  const journal = readerJournal(directory);
  const session = readerSession();
  admitToolSession(session, await preflightTools(session, { record: journal, inspectors: [], signal: new AbortController().signal }), []);
  recordExecutionPlacement(journal, { hosting: 'gcp', isolation: 'docker', location: 'us-central1', host: 'bad host\nname' });

  const byType = eventsOf(journal, directory);
  assert.deepEqual([...byType.keys()], [runContextEvents.preflight, runContextEvents.toolSession, runContextEvents.placement]);
  assert.equal((byType.get(runContextEvents.preflight) as { coverage: string }).coverage, 'partial');
  const admitted = byType.get(runContextEvents.toolSession) as { credentials: unknown[]; grants: unknown[]; subject: string; requiredChecks: string[] };
  assert.equal(admitted.subject, 'reader');
  assert.deepEqual(admitted.requiredChecks, [], 'the console can say a check was advisory instead of guessing');
  assert.deepEqual(admitted.credentials, [{ provider: 'files', resource: 'host', key: 'token', assignment: 'FILES_TOKEN' }]);
  assert.deepEqual(admitted.grants, [{ subject: 'reader', tool: 'readFile', resources: { path: ['a.txt'] }, arguments: {} }]);
  assert.doesNotMatch(JSON.stringify([...byType.values()]), /secret-value/);
  assert.deepEqual(byType.get(runContextEvents.placement), { hosting: 'gcp', isolation: 'docker', location: 'us-central1' });
});

test('a refused admission is recorded with the checks that refused it', async testContext => {
  const directory = mkdtempSync(join(tmpdir(), 'run-context-'));
  testContext.after(() => rmSync(directory, { recursive: true, force: true }));
  const journal = readerJournal(directory);
  const session = readerSession();
  const report = await preflightTools(session, { record: journal, inspectors: [], signal: new AbortController().signal });
  assert.throws(() => admitToolSession(session, report), /PREFLIGHT_REQUIREMENT_UNMET/);

  const byType = eventsOf(journal, directory);
  const denied = byType.get(runContextEvents.admissionDenied) as { reason: string; failedChecks: string[]; subject: string; grants: unknown[] };
  assert.deepEqual([denied.reason, denied.failedChecks, denied.subject, denied.grants.length], ['PREFLIGHT_REQUIREMENT_UNMET', ['files.coverage'], 'reader', 1]);
  assert.doesNotMatch(JSON.stringify(denied), /secret-value/);
  assert.equal(byType.has(runContextEvents.toolSession), false);
  assert.ok(byType.has(runContextEvents.preflight));
});

test('preflight refuses a recorder that cannot record, and false records nothing', async () => {
  const session = readerSession();
  const signal = new AbortController().signal;
  await assert.rejects(preflightTools(session, { record: {}, inspectors: [], signal } as never), /PREFLIGHT_INVALID_CONTEXT/);
  await assert.rejects(preflightTools(session, { record: null, inspectors: [], signal } as never), /PREFLIGHT_INVALID_CONTEXT/);
  const report = await preflightTools(session, { record: false, inspectors: [], signal });
  assert.equal(report.checks.length, 1);
});

test('run-context helpers do nothing without a journal', () => {
  assert.doesNotThrow(() => recordExecutionPlacement(undefined, { hosting: 'github', isolation: 'docker' }));
});
