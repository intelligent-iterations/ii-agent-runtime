import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const starter = new URL('../../templates/codex/', import.meta.url);
const { runtime } = await import(new URL('runtime.mjs', starter).href);
const { beginStarterRunJournal } = await import(new URL('support/starter-telemetry.mjs', starter).href);

test('a failed run stays available for local replay and corrupt journal lines are counted', t => {
  const directory = mkdtempSync(join(tmpdir(), 'codex-telemetry-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const history = beginStarterRunJournal({ ...runtime, harness: { ...runtime.harness, extra: 'ignored-field' } }, { directory });
  const path = join(directory, history.runId);
  const cli = (...arguments_: string[]) => spawnSync(process.execPath, [fileURLToPath(new URL('telemetry.mjs', starter)), ...arguments_],
    { encoding: 'utf8', env: { ...process.env, II_RUNTIME_HISTORY_DIR: directory } });

  history.record('codex', 'capture.incomplete');
  assert.equal(cli('otlp', history.runId, 'traces').status, 1);
  history.finish('failed');
  history.finish('succeeded');
  history.record('supervisor', 'too.late');
  appendFileSync(join(path, 'events.jsonl'), 'broken line\nnull\n');

  const record = JSON.parse(cli('show', history.runId).stdout);
  assert.equal(record.run.status, 'failed');
  assert.equal(record.run.harness.extra, undefined);
  assert.equal(record.unreadableEvents, 2);
  assert.deepEqual(record.events.map((event: { type: string }) => event.type), ['capture.incomplete']);
  assert.equal(JSON.parse(cli('list').stdout).runs[0].runId, history.runId);
  assert.equal(statSync(path).mode & 0o777, 0o700);
  assert.equal(statSync(join(path, 'run.json')).mode & 0o777, 0o600);
  assert.equal(statSync(join(path, 'events.jsonl')).mode & 0o777, 0o600);
  const exported = JSON.parse(cli('otlp', history.runId, 'traces').stdout).resourceSpans[0].scopeSpans[0].spans[0];
  assert.equal(exported.status.code, 2);
  assert.equal(exported.attributes.find((attribute: { key: string }) => attribute.key === 'ii.runtime.capture.incomplete').value.boolValue, true);
  assert.equal(cli('otlp', history.runId, 'constructor').status, 1);
  chmodSync(join(path, 'events.jsonl'), 0o644);
  assert.equal(cli('show', history.runId).status, 1);
});

test('the starter keeps no run history when runtime.mjs turns it off', t => {
  const directory = mkdtempSync(join(tmpdir(), 'codex-telemetry-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  assert.equal(runtime.history, true);
  assert.equal(beginStarterRunJournal({ ...runtime, history: false }, { directory }), undefined);
  assert.deepEqual(readdirSync(directory), []);
});
