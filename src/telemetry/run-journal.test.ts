import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { beginRunJournal, readRunHistory, resumeRunJournal } from './run-journal.js';

test('one serialized journal survives a writer handoff and keeps its byte limit and terminal state', () => {
  const root = mkdtempSync(join(tmpdir(), 'journal-handoff-'));
  const marker = join(root, '.owner');
  const owner = randomUUID();
  writeFileSync(marker, owner, { flag: 'wx', mode: 0o600 });
  try {
    const metadata = { runtime: 'test', harness: { version: 'test', model: 'unknown' },
      worker: { image: 'test', cpu: 1, memoryMiB: 128, timeoutSeconds: 5 } };
    const start = beginRunJournal({ directory: root, metadata, configuration: {} });
    assert.ok(start);
    start.record('test', 'opened', { text: 'a'.repeat(1100000) });
    const resumed = resumeRunJournal(root, start.runId);
    assert.ok(resumed);
    resumed.record('test', 'oversized', { text: 'b'.repeat(1100000) });
    resumed.record('test', 'closed');
    resumed.finish('ended');
    const record = readRunHistory(start.runId, root);
    assert.deepEqual(record?.events.map(event => event.type), ['opened', 'closed']);
    assert.equal(record?.run.droppedEvents, 1);
    assert.equal(record.run.status, 'ended');
    assert.equal(resumeRunJournal(root, start.runId), undefined);
    assert.equal(resumeRunJournal(root, '../invalid'), undefined);
  } finally {
    assert.equal(readFileSync(marker, 'utf8'), owner);
    rmSync(root, { recursive: true });
  }
});

test('a journal keeps the run limits it was given, and only the ones that are limits', testContext => {
  const root = mkdtempSync(join(tmpdir(), 'journal-limits-'));
  testContext.after(() => rmSync(root, { recursive: true, force: true }));
  const summary = (limits: object) => {
    const journal = beginRunJournal({ directory: root, metadata: { runtime: 'test', limits }, configuration: {} })!;
    journal.finish('succeeded');
    return readRunHistory(journal.runId, root)!.run.limits;
  };
  assert.deepEqual(summary({ maxModelRequests: 6, maxModelCostMicrousdPerRun: 500_000, maxInputTokensPerRequest: 64_000 }),
    { maxModelRequests: 6, maxModelCostMicrousdPerRun: 500_000 });
  assert.deepEqual(summary({ maxModelRequests: 0, maxModelCostMicrousdPerRun: 'all' }), {});
});
