import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { beginRunJournal, readRunHistory } from './run-journal.js';
import { exportRunOtlp } from './otlp-http-exporter.js';

const metadata = {
  runtime: 'fixture', harness: { version: '1.0', model: 'fixture-model' },
  worker: { image: 'fixture', cpu: 1, memoryMiB: 1024, timeoutSeconds: 60 },
};
const context = { harnessName: 'fixture-harness', modelProvider: 'fixture-provider' };

test('the exporter retries transient refusals and keeps the failed run during outages and partial acceptance', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'codex-telemetry-http-'));
  const requests: Array<{ path: string; body: string; authorization?: string }> = [];
  const collector = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const path = request.url ?? '';
    const authorization = request.headers.authorization;
    requests.push({ path, body, ...(authorization ? { authorization } : {}) });
    if (path.endsWith('/logs')) response.writeHead(200, { 'Content-Type': 'application/json' }).end('{"partialSuccess":{"rejectedLogRecords":"1"}}');
    if (path.endsWith('/traces') && requests.filter(entry => entry.path === path).length === 1)
      response.writeHead(503, { 'Retry-After': '0' }).end();
    else if (path.endsWith('/traces')) response.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
    // The metrics receiver intentionally stalls until the launcher's timeout aborts it.
  });
  t.after(async () => {
    collector.closeAllConnections();
    await new Promise<void>(resolve => collector.close(() => resolve()));
    rmSync(directory, { recursive: true, force: true });
  });
  await new Promise<void>(resolve => collector.listen(0, '127.0.0.1', () => resolve()));
  const address = collector.address();
  assert.ok(address && typeof address === 'object');
  const endpoint = `http://127.0.0.1:${address.port}`;
  const history = beginRunJournal({ directory, metadata, configuration: metadata });
  assert.ok(history);
  history.record('gateway', 'model.request.completed', {
    requestId: 1, durationMs: 10, usage: { inputTokens: 20, outputTokens: 5 }, outcome: 'completed',
  });
  history.record('fixture-harness', 'thread.discovered', { threadId: 'child', parentThreadId: 'root' });
  history.record('supervisor', 'run.failed');
  history.finish('failed');
  const record = readRunHistory(history.runId, directory);
  const warned: string[] = [];
  assert.ok(record);
  await exportRunOtlp(record, context, { env: { OTEL_EXPORTER_OTLP_ENDPOINT: endpoint, OTEL_EXPORTER_OTLP_TIMEOUT: '750',
    OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Bearer%20synthetic-collector-credential' }, warn: (signal: string) => warned.push(signal) });
  assert.deepEqual(warned.sort(), ['logs', 'metrics']);
  assert.deepEqual(requests.map(entry => entry.path).sort(), ['/v1/logs', '/v1/metrics', '/v1/traces', '/v1/traces']);
  assert.ok(requests.every(entry => entry.authorization === 'Bearer synthetic-collector-credential' && !entry.body.includes('synthetic-collector-credential')));
  const traces = requests.filter(entry => entry.path === '/v1/traces');
  assert.equal(traces[0]!.body, traces[1]!.body);
  assert.match(traces[0]!.body, /fixture-harness subagent/);
  assert.match(requests.find(entry => entry.path === '/v1/metrics')!.body, /fixture-provider/);
  assert.deepEqual(readRunHistory(history.runId, directory), record);
});
