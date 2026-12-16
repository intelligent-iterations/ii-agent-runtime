import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listRunHistory, readRunHistory } from '@intelligent-iterations/ii-agent-runtime/telemetry';
import { main } from '../src/app.js';
import { codexRunContext } from '../src/codex/codex-execution.js';
import { interceptGoogle, testCredential } from './intercept-google.js';

// Tests never write into your run history; the journal test below passes its own temporary directory.
process.env.II_RUNTIME_HISTORY_DISABLED = '1';

const example = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
const filled = { ...example, project: 'ii-demo-shop', resource: 'checkout' };

/** A stand-in for logging.googleapis.com, reached only through interceptGoogle. */
async function fakeGoogle(handle: (body: any, response: ServerResponse) => void) {
  const bodies: any[] = [];
  const server = createServer(async (request: IncomingMessage, response) => {
    let data = ''; for await (const chunk of request) data += chunk;
    bodies.push(JSON.parse(data)); handle(bodies.at(-1), response);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  return { bodies, origin: `http://127.0.0.1:${(server.address() as { port: number }).port}`, close: () => server.close() };
}

function configFile(settings: object) {
  const directory = mkdtempSync(join(tmpdir(), 'cloud-logging-cli-test-'));
  writeFileSync(join(directory, 'config.json'), JSON.stringify(settings));
  return { path: join(directory, 'config.json'), remove: () => rmSync(directory, { recursive: true, force: true }) };
}

test('the read path tells a grant denial from an upstream failure, and prints the upstream reason only on the host', async () => {
  const google = await fakeGoogle((_body, response) => { response.statusCode = 403; response.end('{"error":{"code":403,"message":"Permission denied"}}'); });
  const config = configFile({ ...filled, resourceType: 'cloud_run_revision', logView: 'locations/global/buckets/_Default/views/v' });
  const stdout: string[] = [], stderr: string[] = [];
  const options = {
    google: { fetch: interceptGoogle(google.origin), resolveCredential: testCredential },
    terminal: { writeLine: (line: string) => stdout.push(line), writeError: (line: string) => stderr.push(line) },
  };
  try {
    await assert.rejects(main(['--read', '--config', config.path, '--resource', 'payments'], options),
      /^Error: Request denied by the gateway grant \(HTTP 403\): only projects\/ii-demo-shop, service_name="checkout" is allowed$/);
    assert.equal(google.bodies.length, 0);
    await assert.rejects(main(['--read', '--config', config.path], options), /Gateway HTTP 502: the upstream request failed; see the reason above/);
    assert.deepEqual(stderr, ['Cloud Logging request failed (HTTP 403)']);
    assert.deepEqual(google.bodies.map(body => body.resourceNames), [['projects/ii-demo-shop/locations/global/buckets/_Default/views/v']]);
  } finally { google.close(); config.remove(); }
});

test('a placeholder config fails with one plain line from the real CLI process', async () => {
  const result = await new Promise<{ code: number; stdout: string; stderr: string }>(resolve =>
    execFile(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('../src/cli.ts', import.meta.url)), '--read', '--config',
      fileURLToPath(new URL('../config.example.json', import.meta.url))], { encoding: 'utf8', timeout: 60000 },
    (error, stdout, stderr) => resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr })));
  assert.deepEqual([result.code, result.stdout, result.stderr], [1, '', 'Set "project" in config.json to your Google Cloud project ID\n']);
});

test('the demo reads the granted service, denies the rest before Google is called, and uses the credential once', async () => {
  const now = Date.now();
  const entry = (insertId: string, minutesAgo: number) => ({ insertId, severity: 'ERROR', textPayload: 'Stripe API timeout after 10000 ms',
    timestamp: new Date(now - minutesAgo * 60000).toISOString(), logName: 'projects/ii-demo-shop/logs/run.googleapis.com%2Fstderr',
    resource: { type: 'cloud_run_revision', labels: { service_name: 'checkout' } } });
  const google = await fakeGoogle((_body, response) => { response.setHeader('content-type', 'application/json'); response.end(JSON.stringify({ entries: [entry('a', 3), entry('b', 9)] })); });
  const config = configFile({ ...filled, resourceType: 'cloud_run_revision' });
  let credentials = 0;
  const stdout: string[] = [], stderr: string[] = [];
  try {
    const code = await main(['--demo', '--config', config.path, '--minutes', '60'], {
      google: { fetch: interceptGoogle(google.origin), resolveCredential: () => { credentials++; return testCredential(); } },
      terminal: { writeLine: line => stdout.push(line), writeError: line => stderr.push(line) },
    });
    const text = stdout.join('\n');
    assert.equal(code, 0, text + stderr.join('\n'));
    assert.match(text, /2 ERROR-or-higher entries in 1 group\./);
    assert.match(text, /2\. Read another service, "payments":\n {3}Denied by the gateway grant \(HTTP 403\)\./);
    assert.match(text, /3\. Delete a log:\n {3}Denied \(HTTP 403\): the gateway exposes no write operation\./);
    assert.match(text, /Google received 1 request, all for the granted read/);
    assert.equal(google.bodies.length, 1); assert.equal(credentials, 1); assert.deepEqual(stderr, []);
  } finally { google.close(); config.remove(); }
});

test('when Google refuses the read, the demo still shows both denials and exits 1', async () => {
  const google = await fakeGoogle((_body, response) => { response.statusCode = 403; response.end('{}'); });
  const config = configFile({ ...filled, resourceType: 'cloud_run_revision' });
  const stdout: string[] = [], stderr: string[] = [];
  try {
    const code = await main(['--demo', '--config', config.path], {
      google: { fetch: interceptGoogle(google.origin), resolveCredential: testCredential },
      terminal: { writeLine: line => stdout.push(line), writeError: line => stderr.push(line) },
    });
    assert.equal(code, 1);
    assert.match(stdout.join('\n'), /Failed: gateway HTTP 502; the reason is printed above\.[^]*Denied by the gateway grant[^]*no write operation/);
    assert.deepEqual(stderr, ['Cloud Logging request failed (HTTP 403)']);
  } finally { google.close(); config.remove(); }
});

test('each run records its journal: the admitted tool, every call with its verdict and target, and no log content', async () => {
  const entry = { insertId: 'a', severity: 'ERROR', textPayload: 'Stripe API timeout after 10000 ms', timestamp: new Date().toISOString(),
    logName: 'projects/ii-demo-shop/logs/run.googleapis.com%2Fstderr', resource: { type: 'cloud_run_revision', labels: { service_name: 'checkout' } } };
  const google = await fakeGoogle((_body, response) => { response.setHeader('content-type', 'application/json'); response.end(JSON.stringify({ entries: [entry] })); });
  const config = configFile({ ...filled, resourceType: 'cloud_run_revision' });
  const history = mkdtempSync(join(tmpdir(), 'cloud-logging-history-test-'));
  const options = { history, google: { fetch: interceptGoogle(google.origin), resolveCredential: testCredential },
    terminal: { writeLine: () => {}, writeError: () => {} } };
  try {
    assert.equal(await main(['--demo', '--config', config.path, '--minutes', '60'], options), 0);
    await assert.rejects(main(['--read', '--config', config.path, '--resource', 'payments'], options), /denied by the gateway grant/);
    const records = listRunHistory(history).runs.map(run => readRunHistory(run.runId, history)!);
    const [demo, read] = ['succeeded', 'failed'].map(status => records.find(record => record.run.status === status)!);
    assert.equal(records.length, 2); assert.ok(demo && read);
    assert.equal(demo.run.runtime, 'cloud-logging'); assert.match(demo.run.configurationDigest, /^sha256:[0-9a-f]{64}$/);
    assert.equal(demo.run.harness, undefined, 'the demo runs no model'); assert.equal(demo.run.worker, undefined, 'and starts no worker');
    assert.deepEqual(demo.events.map(event => `${event.source}:${event.type}`), ['runtime:preflight.completed', 'runtime:tools.admitted',
      'gateway:tool.started', 'gateway:tool.completed', 'gateway:tool.started', 'gateway:tool.completed', 'gateway:tool.started', 'gateway:tool.completed',
      'gateway:gateway.usage']);
    const admitted = demo.events[1]!.data as { subject: string; tools: Array<{ name: string }>; grants: Array<{ resources: unknown }>; requiredChecks: string[] };
    assert.deepEqual([admitted.subject, admitted.tools.map(tool => tool.name), admitted.grants[0]!.resources, admitted.requiredChecks],
      ['cloud-logging-codex', ['cloudLoggingErrors'], { project: ['ii-demo-shop'], resource: ['checkout'] }, []]);
    const calls = (record: typeof demo) => record.events.filter(event => event.type.startsWith('tool.')).map(({ data: { callId, durationMs, ...call } }) => {
      assert.equal(typeof callId, 'string'); return call;
    });
    const granted = { tool: 'cloudLoggingErrors', project: 'ii-demo-shop', resource: 'checkout' };
    const other = { ...granted, resource: 'payments' };
    assert.deepEqual(calls(demo), [
      granted, { ...granted, verdict: 'allowed', status: 200 }, other, { ...other, verdict: 'refused', status: 403 },
      { tool: 'deleteLog' }, { tool: 'deleteLog', verdict: 'refused', status: 403 },
    ]);
    assert.deepEqual(calls(read).filter(call => 'verdict' in call), [{ ...other, verdict: 'refused', status: 403 }]);
    const recorded = JSON.stringify([demo, read]);
    for (const secret of ['Stripe', 'test-only-token', 'insertId']) assert.ok(!recorded.includes(secret), `${secret} must not be recorded`);
  } finally { google.close(); config.remove(); rmSync(history, { recursive: true, force: true }); }
});

test('a Codex run is recorded with its harness and isolated worker', () => {
  assert.deepEqual(codexRunContext({ ...filled, resourceType: 'cloud_run_revision' }), {
    harness: { name: 'codex', version: JSON.parse(readFileSync(new URL('../worker/package.json', import.meta.url), 'utf8')).dependencies['@openai/codex'],
      model: example.model },
    worker: { image: example.image, cpu: 1, memoryMiB: 2048, timeoutSeconds: 900 },
    limits: { maxModelRequests: 12, maxInputTokensPerRequest: 64_000, maxOutputTokensPerRequest: 4_000, maxModelCostMicrousdPerRun: 2_000_000 },
  });
});
