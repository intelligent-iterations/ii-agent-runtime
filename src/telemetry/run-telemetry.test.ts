import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { listRunHistory, localRunHistory, readRunHistory } from './run-journal.js';
import { runTelemetry, telemetryToFile, withRunTelemetry, type RunTelemetryRecord } from './run-telemetry.js';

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
  await withRunTelemetry(runTelemetry({ history: false }), { runtime: 'sample' }, observation => {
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

test('a history destination journals each run: its events, then total model and gateway usage, then its status', async testContext => {
  const directory = mkdtempSync(join(tmpdir(), 'run-history-'));
  testContext.after(() => rmSync(directory, { recursive: true, force: true }));
  const history = join(directory, 'history');
  const file = join(directory, 'runs.jsonl');
  const telemetry = runTelemetry({ file, history });
  const worker = { image: 'node:22', cpu: 1, memoryMiB: 512, timeoutSeconds: 60 };
  await withRunTelemetry(telemetry, { runtime: 'sample', worker, configuration: { id: 'sample' } }, observation => {
    observation.record('supervisor', 'worker.provisioned', { hosting: 'local' });
    observation.observeModel(() => ({ generationRequests: 2, reservedMicrousd: 4, usageComplete: true, usage: { inputTokens: 10, outputTokens: 5 } }));
    observation.observeModel(() => ({ generationRequests: 1, usageComplete: false, prompt: 'private', usage: { inputTokens: 3, outputTokens: 1 } }));
    observation.observeGateway(() => ({ requests: 3, transferredBytes: 7, body: 'private' }));
  });
  await withRunTelemetry(telemetry, { runtime: 'sample' }, observation => observation.setStatus('denied'));

  const { runs } = listRunHistory(history);
  assert.deepEqual(runs.map(run => run.status).sort(), ['denied', 'succeeded']);
  const succeeded = readRunHistory(runs.find(run => run.status === 'succeeded')!.runId, history)!;
  assert.deepEqual(succeeded.run.worker, worker);
  assert.equal(succeeded.run.harness, undefined);
  assert.deepEqual(succeeded.events.map(event => [event.source, event.type]),
    [['supervisor', 'worker.provisioned'], ['gateway', 'model.usage'], ['gateway', 'gateway.usage']]);
  assert.deepEqual(succeeded.events[1]!.data, { generationRequests: 3, reportedRequests: 0, reservedMicrousd: 4,
    usage: { inputTokens: 13, cachedInputTokens: 0, outputTokens: 6, reasoningTokens: 0 }, usageComplete: false });
  assert.deepEqual(succeeded.events[2]!.data, { requests: 3, transferredBytes: 7 });
  const lines: RunTelemetryRecord[] = readFileSync(file, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(lines.map(line => line.runId).sort(), runs.map(run => run.runId).sort());
  const denied = readRunHistory(runs.find(run => run.status === 'denied')!.runId, history)!;
  assert.deepEqual([denied.run.worker, denied.events], [undefined, []]);
});

test('the local run history is one directory per project unless the environment chooses another or none', () => {
  const project = mkdtempSync(join(tmpdir(), 'run-history-project-'));
  try {
    assert.match(localRunHistory(project, {})!, /[/]\.local[/]state[/]ii-agent-runtime[/][0-9a-f]{20}$/);
    assert.equal(localRunHistory(project, {}), localRunHistory(project, {}));
    assert.equal(localRunHistory(project, { II_RUNTIME_HISTORY_DIR: '/tmp/history' }), '/tmp/history');
    assert.equal(localRunHistory(project, { II_RUNTIME_HISTORY_DIR: '/tmp/history', II_RUNTIME_HISTORY_DISABLED: '1' }), undefined);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

/** A local OTLP/HTTP collector: it keeps each request's path, headers and JSON body, and answers with `status`. */
async function localCollector(testContext: { after(fn: () => unknown): void }, status = 200) {
  const received: { path: string; authorization: string | undefined; body: any }[] = [];
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      received.push({ path: request.url ?? '', authorization: request.headers.authorization, body: JSON.parse(body) });
      response.writeHead(status, { 'content-type': 'application/json' }).end('{}');
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  testContext.after(() => new Promise(resolve => server.close(resolve)));
  return { received, endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}/otel` };
}

test('an OTLP destination sends each finished run to the collector: its stages as spans, every event as a log', async testContext => {
  const directory = mkdtempSync(join(tmpdir(), 'run-otlp-'));
  testContext.after(() => rmSync(directory, { recursive: true, force: true }));
  const { received, endpoint } = await localCollector(testContext);
  const env = { OTEL_EXPORTER_OTLP_ENDPOINT: endpoint, OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Bearer%20synthetic-collector-key' };
  const telemetry = runTelemetry({ history: join(directory, 'history'), otlp: { env, harnessName: 'codex', modelProvider: 'openai' } });
  const result = await withRunTelemetry(telemetry, { runtime: 'sample', harness: { name: 'codex', version: '0.159.2', model: 'gpt-5-codex' } },
    observation => {
      observation.record('launch', 'launch.authorized', { stage: 'authorization' });
      observation.record('supervisor', 'worker.setup.started');
      observation.record('supervisor', 'worker.setup.completed', { exitCode: 0, seconds: 41 });
      observation.record('supervisor', 'worker.isolated');
      observation.record('supervisor', 'agent.started');
      observation.record('gateway', 'model.request.started', { requestId: 1, model: 'gpt-5-codex' });
      observation.record('gateway', 'model.request.completed', { requestId: 1, outcome: 'completed', usage: { inputTokens: 900, outputTokens: 120 } });
      observation.record('supervisor', 'agent.failed', { exitCode: 1 });
      observation.record('supervisor', 'cleanup.completed');
      return 'pull request opened';
    });

  assert.equal(result, 'pull request opened');
  assert.deepEqual(received.map(request => request.path).sort(), ['/otel/v1/logs', '/otel/v1/metrics', '/otel/v1/traces']);
  assert.ok(received.every(request => request.authorization === 'Bearer synthetic-collector-key'));
  const spans = received.find(request => request.path === '/otel/v1/traces')!.body.resourceSpans[0].scopeSpans[0].spans;
  assert.deepEqual(spans.map((span: { name: string }) => span.name).sort(), ['agent', 'agent run', 'chat gpt-5-codex', 'worker.setup']);
  const byName = Object.fromEntries(spans.map((span: { name: string }) => [span.name, span]));
  assert.equal(byName['worker.setup'].status.code, 0);
  assert.equal(byName['agent'].status.code, 2);
  assert.equal(byName['agent'].parentSpanId, byName['agent run'].spanId);
  const logs = received.find(request => request.path === '/otel/v1/logs')!.body.resourceLogs[0].scopeLogs[0].logRecords;
  const names = logs.map((log: { eventName: string }) => log.eventName);
  for (const name of ['launch.launch.authorized', 'supervisor.worker.isolated', 'supervisor.cleanup.completed', 'supervisor.run.finished'])
    assert.ok(names.includes(name), name);
  assert.equal(logs.find((log: { eventName: string }) => log.eventName === 'supervisor.agent.started').spanId, byName['agent'].spanId);
  assert.equal(new Set(logs.map((log: { traceId: string }) => log.traceId)).size, 1);
});

test('a collector that refuses the export leaves the run result and its journal; export without a history fails', async testContext => {
  const directory = mkdtempSync(join(tmpdir(), 'run-otlp-refused-'));
  testContext.after(() => rmSync(directory, { recursive: true, force: true }));
  const { received, endpoint } = await localCollector(testContext, 400);
  const warning = testContext.mock.method(process, 'emitWarning', () => {});
  const history = join(directory, 'history');
  const otlp = { env: { OTEL_EXPORTER_OTLP_ENDPOINT: endpoint }, harnessName: 'codex', modelProvider: 'openai' };
  assert.equal(await withRunTelemetry(runTelemetry({ history, otlp }), { runtime: 'sample' }, () => 'kept'), 'kept');
  assert.equal(received.length, 3);
  assert.equal(warning.mock.calls.length, 3);
  assert.deepEqual(listRunHistory(history).runs.map(run => run.status), ['succeeded']);
  assert.throws(() => runTelemetry({ otlp, history: false }), /needs a run history/);
});
