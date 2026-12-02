import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { startGateway } from './cloud-logging-gateway.js';
import { filterFor, MAX_WINDOW_MS, type Scope } from './cloud-logging-query.js';
import { interceptGoogle } from '../../test/intercept-google.js';

// Fixtures follow the documented entries.list response shape (LogEntry, nextPageToken). They are not live captures.
const scope: Scope = { project: 'ii-demo-checkout', resourceType: 'cloud_function', resource: 'checkout' };
const resource = (name: string) => ({ type: 'cloud_function', labels: { function_name: name, region: 'us-central1', project_id: 'ii-demo-checkout' } });

test('real runtime gateway enforces project, resource, operation, input and credential isolation before Google', async () => {
  const now = Date.now();
  const fixture = await loggingGatewayFixture(now);
  const { gateway, calls, hostLines, resolutionCount } = fixture;
  const query = { project: scope.project, resource: scope.resource, startTime: now - 60000, endTime: now };
  try {
    await assertRejectedRequests(gateway, query);
    assert.equal(calls.length, 0);
    assert.equal(resolutionCount(), 0);
    await assertScopedLogRead(fixture, query);
    const { call } = gatewayRequests(gateway);
    assert.equal((await call('cloudLoggingErrors', { ...query, startTime: now - MAX_WINDOW_MS - 1 })).status, 502);
    assert.equal((await call('cloudLoggingErrors', { ...query, startTime: now + 120000, endTime: now + 180000 })).status, 502);
    assert.equal(calls.length, 2);
    assert.deepEqual(hostLines, Array(2).fill('Cloud Logging read not attempted: Invalid time window'));
  } finally {
    await fixture.close();
  }
});

type LoggingGateway = Awaited<ReturnType<typeof startGateway>>;
type LogQuery = { project: string; resource: string; startTime: number; endTime: number };

async function loggingGatewayFixture(now: number) {
  const calls: Array<{ path: string; auth: string; body: any }> = [];
  const secret = 'ya29.unit-token-that-must-not-reach-the-agent';
  let resolution = 0;
  const hostLines: string[] = [];
  const server = createServer(async (request, response) => {
    let data = ''; for await (const chunk of request) data += chunk;
    calls.push({ path: String(request.url), auth: String(request.headers.authorization), body: JSON.parse(data) });
    response.setHeader('content-type', 'application/json');
    if (calls.length === 1) { response.end(JSON.stringify({ entries: [], nextPageToken: 'page-two' })); return; }
    const timestampMillisecondsAgo = (delayMs: number) => new Date(now - delayMs).toISOString();
    response.end(JSON.stringify({ entries: [
      { insertId: 'e-1', timestamp: timestampMillisecondsAgo(1000), severity: 'ERROR', resource: resource('checkout'), textPayload: 'Error: checkout timeout',
        logName: 'projects/ii-demo-checkout/logs/cloudfunctions.googleapis.com%2Fcloud-functions' },
      { insertId: 'e-1', timestamp: timestampMillisecondsAgo(1000), severity: 'ERROR', resource: resource('checkout'), textPayload: 'Error: checkout timeout' },
      { insertId: 'e-2', timestamp: timestampMillisecondsAgo(2000), severity: 'INFO', resource: resource('checkout'), textPayload: 'started' },
      { insertId: 'e-3', timestamp: timestampMillisecondsAgo(2000), severity: 'ERROR', resource: resource('payments'), textPayload: 'other function' },
      { insertId: 'e-4', timestamp: timestampMillisecondsAgo(MAX_WINDOW_MS * 2), severity: 'ERROR', resource: resource('checkout'), textPayload: 'too old' },
    ] }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address() as { port: number };
  const gateway = await startGateway({ ...scope, address: '127.0.0.1', fetch: interceptGoogle(`http://127.0.0.1:${address.port}`),
    deadlineMs: now + 60000, signal: new AbortController().signal,
    resolveCredential: async () => { resolution++; return { values: { accessToken: secret }, expiresAt: now + 60000 }; },
    model: { respond: async () => new Response(null, { status: 403 }) }, hostLog: line => hostLines.push(line) });
  return {
    gateway, calls, secret, hostLines, resolutionCount: () => resolution,
    async close() {
      await gateway.close();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

function gatewayRequests(gateway: LoggingGateway) {
  const headers = { authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' };
  const call = (name: string, toolArguments: unknown) => fetch(`${gateway.endpoint}/tools/${name}`, { method: 'POST', headers, body: JSON.stringify(toolArguments) });
  return { headers, call };
}

async function assertRejectedRequests(gateway: LoggingGateway, query: LogQuery): Promise<void> {
  const { call } = gatewayRequests(gateway);
  assert.equal((await call('cloudLoggingErrors', { ...query, project: 'ii-demo-payments' })).status, 403);
  assert.equal((await call('cloudLoggingErrors', { ...query, resource: 'payments' })).status, 403);
  assert.equal((await call('deleteLog', query)).status, 403);
  assert.equal((await call('cloudLoggingErrors', { ...query, filter: 'severity>=DEBUG' })).status, 400);
  assert.equal((await call('cloudLoggingErrors', { ...query, endpoint: 'https://evil.invalid' })).status, 400);
  assert.equal((await call('cloudLoggingErrors', { ...query, resource: 'checkout" OR resource.type="gce_instance' })).status, 400);
  assert.equal((await call('cloudLoggingErrors', { ...query, startTime: 'yesterday' })).status, 400);
  assert.equal((await fetch(`${gateway.endpoint}/tools`)).status, 403);
}

async function assertScopedLogRead({ gateway, secret, calls, resolutionCount }: Awaited<ReturnType<typeof loggingGatewayFixture>>,
  query: LogQuery): Promise<void> {
  const { headers, call } = gatewayRequests(gateway);
  const discovery = await (await fetch(`${gateway.endpoint}/tools`, { headers })).text();
  assert.ok(!discovery.includes(secret)); assert.ok(!discovery.includes('deleteLog'));
  const response = await call('cloudLoggingErrors', query);
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.matchedEntries, 1); assert.equal(result.errors[0].references[0].insertId, 'e-1');
  assert.equal(result.truncated, false); assert.equal(calls.length, 2); assert.equal(resolutionCount(), 1);
  assert.ok(calls.every(call => call.path === '/v2/entries:list' && call.auth === `Bearer ${secret}` &&
    JSON.stringify(call.body.resourceNames) === '["projects/ii-demo-checkout"]' && call.body.filter === filterFor(scope, query.startTime, query.endTime)));
  assert.equal(calls[0]!.body.pageToken, undefined); assert.equal(calls[1]!.body.pageToken, 'page-two');
  assert.ok(!JSON.stringify(result).includes(secret));
  assert.equal(gateway.report.coverage, 'partial'); assert.equal(gateway.report.checks[0]!.status, 'unknown');
}

test('upstream failure reasons reach only the trusted host, one capped line without secrets', async () => {
  const now = Date.now(), lines: string[] = [];
  const query = { project: scope.project, resource: scope.resource, startTime: now - 60000, endTime: now };
  const attempt = async (endpoint: string, resolveCredential: () => Promise<{ values: Record<string, string>; expiresAt: number }>) => {
    const gateway = await startGateway({ ...scope, address: '127.0.0.1', fetch: interceptGoogle(endpoint), deadlineMs: now + 60000, signal: new AbortController().signal,
      resolveCredential, model: { respond: async () => new Response(null, { status: 403 }) }, hostLog: line => lines.push(line) });
    try {
      const response = await fetch(`${gateway.endpoint}/tools/cloudLoggingErrors`, { method: 'POST', body: JSON.stringify(query),
        headers: { authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' } });
      return { status: response.status, body: await response.text() };
    } finally { await gateway.close(); }
  };
  const token = async () => ({ values: { accessToken: 'ya29.host-only' }, expiresAt: now + 60000 });
  // A closed port, a Google HTTP 403, and two credential failures whose messages carry secret-shaped text.
  const port = await recentlyClosedPort();
  const forbidden = createServer((_request, response) => { response.statusCode = 403; response.end('{"error":{"code":403,"message":"Permission denied on ya29.leak"}}'); });
  forbidden.listen(0, '127.0.0.1'); await once(forbidden, 'listening');
  const google = `http://127.0.0.1:${(forbidden.address() as { port: number }).port}`;
  const results = [
    await attempt(`http://127.0.0.1:${port}`, token),
    await attempt(google, token),
    await attempt(google, invalidCredential('refresh')),
    await attempt(google, invalidCredential('json')),
  ];
  forbidden.close();
  // The agent's view: only a generic 502, never the reason.
  for (const result of results) assert.deepEqual(result, { status: 502, body: 'Agent gateway request denied.' });
  assert.deepEqual(lines, ['Cloud Logging endpoint unreachable (ECONNREFUSED)', 'Cloud Logging request failed (HTTP 403)',
    'Google credentials unavailable: Could not refresh access token [redacted] [redacted]',
    'Google credentials unavailable: the credential file is not valid JSON']);
  assert.ok(lines.every(line => !line.includes('ya29') && !line.includes('MIIE') && !line.includes('\n')));
});

async function recentlyClosedPort(): Promise<number> {
  const closed = createServer(); closed.listen(0, '127.0.0.1'); await once(closed, 'listening');
  const port = (closed.address() as { port: number }).port; await new Promise<void>(resolve => closed.close(() => resolve()));
  return port;
}

function invalidCredential(kind: 'refresh' | 'json') {
  const leaked = 'ya29.a0AfB_byC-secret-access-token-value';
  // Key-shaped test input, assembled at run time so secret scanners don't flag this file.
  const pemBegin = ['-----BEGIN', 'PRIVATE', 'KEY-----'].join(' '), pemEnd = ['-----END', 'PRIVATE', 'KEY-----'].join(' ');
  return async () => {
    if (kind === 'json') return JSON.parse(`{"private_key": "${pemBegin}MIIEvQ`);
    throw Error(`Could not refresh access token ${leaked}\n${pemBegin}\nMIIEv\n${pemEnd}`);
  };
}
