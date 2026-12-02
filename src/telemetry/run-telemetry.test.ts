import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { telemetryToFile, withRunTelemetry, type RunTelemetryRecord } from './run-telemetry.js';

test('concurrent runs append only status and known counters to the selected file', async testContext => {
  const directory = mkdtempSync(join(tmpdir(), 'run-telemetry-'));
  testContext.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'runs.jsonl');
  const telemetry = telemetryToFile(path);
  const prevented = new Error('private worker output');
  const cancelled = new AbortController();
  const outcomes = await Promise.allSettled([
    withRunTelemetry(telemetry, { runtime: 'sample' }, observation => {
      observation.observeModel(() => ({
        generationRequests: 2, reservedMicrousd: 4, usageComplete: true, prompt: 'private model input',
        usage: { inputTokens: 10, outputTokens: 5, reasoningTokens: -1, key: 'private provider token' },
      }));
      observation.observeGateway(() => ({ requests: 3, transferredBytes: 7, body: 'private tool output' }));
      return 42;
    }),
    withRunTelemetry(telemetry, { runtime: 'sample' }, observation => observation.setStatus('denied')),
    withRunTelemetry(telemetry, { runtime: 'sample' }, () => { throw prevented; }),
    withRunTelemetry(telemetry, { runtime: 'sample', signal: cancelled.signal }, () => {
      cancelled.abort();
      cancelled.signal.throwIfAborted();
    }),
  ]);
  assert.deepEqual(outcomes[0], { status: 'fulfilled', value: 42 });
  assert.deepEqual(outcomes[2], { status: 'rejected', reason: prevented });
  const raw = readFileSync(path, 'utf8');
  assert.doesNotMatch(raw, /private/);
  const records: RunTelemetryRecord[] = raw.trimEnd().split('\n').map(line => JSON.parse(line));
  assert.equal(new Set(records.map(record => record.runId)).size, 4);
  assert.deepEqual(records.map(record => record.status).sort(), ['cancelled', 'denied', 'failed', 'succeeded']);
  for (const record of records) {
    assert.equal(record.schemaVersion, 1);
    assert.equal(record.runtime, 'sample');
    assert.ok(record.durationMs >= 0);
  }
  const completed = records.find(record => record.status === 'succeeded')!;
  assert.deepEqual(completed.modelUsage, [{ generationRequests: 2, reservedMicrousd: 4, inputTokens: 10, outputTokens: 5, usageComplete: true }]);
  assert.deepEqual(completed.gatewayUsage, [{ requests: 3, transferredBytes: 7 }]);
});

test('disabled telemetry leaves snapshots idle and a destination error preserves the run result', async testContext => {
  await withRunTelemetry(telemetryToFile(), { runtime: 'sample' }, observation => {
    observation.observeModel(() => assert.fail('a disabled observer reads no snapshots'));
  });

  const directory = mkdtempSync(join(tmpdir(), 'run-telemetry-link-'));
  testContext.after(() => rmSync(directory, { recursive: true, force: true }));
  const existing = join(directory, 'existing');
  const link = join(directory, 'runs.jsonl');
  writeFileSync(existing, 'leave existing data intact');
  symlinkSync(existing, link);
  const warning = testContext.mock.method(process, 'emitWarning', () => {});
  assert.equal(await withRunTelemetry(telemetryToFile(link), { runtime: 'sample' }, () => 'completed'), 'completed');
  assert.equal(readFileSync(existing, 'utf8'), 'leave existing data intact');
  assert.deepEqual(warning.mock.calls[0]?.arguments, ['Could not write run telemetry', { code: 'RUN_TELEMETRY_WRITE_FAILED' }]);
});
