import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Scope } from './cloud-logging-query.js';
import { cloudLoggingOperation, cloudLoggingTool } from './cloud-logging-read.js';

const scope: Scope = { project: 'ii-demo-checkout', resourceType: 'cloud_function', resource: 'checkout' };

function loggingInput() {
  const context = { subject: 'cloud-logging-codex', executionId: 'x', attemptId: '1', inputDigest: 'x', deadlineMs: Date.now() + 60000, signal: new AbortController().signal };
  const credential = { values: { accessToken: 't' }, expiresAt: Date.now() + 60000 };
  const input = { project: scope.project, resource: scope.resource, startTime: Date.now() - 60000, endTime: Date.now() };
  return { context, credential, input };
}

test('a repeated page token stops pagination', async () => {
  const { context, credential, input } = loggingInput();
  let pages = 0;
  const looping = cloudLoggingOperation({ resourceType: 'cloud_function',
    fetch: async () => { pages++; return Response.json({ entries: [], nextPageToken: 'same' }); } });
  const result = await looping.execute(input, credential, context) as { truncated: boolean };
  assert.equal(result.truncated, true); assert.equal(pages, 2);
});

test('transient provider errors retry within the configured bound', async () => {
  const { context, credential, input } = loggingInput();
  let calls = 0;
  const flaky = cloudLoggingOperation({ resourceType: 'cloud_function', retryDelaysMs: [1, 1],
    fetch: async () => ++calls < 3 ? new Response('{}', { status: calls === 1 ? 500 : 503 }) : Response.json({ entries: [] }) });
  assert.equal((await flaky.execute(input, credential, context) as { matchedEntries: number }).matchedEntries, 0);
  assert.equal(calls, 3);
  calls = 0;
  const down = cloudLoggingOperation({ resourceType: 'cloud_function', retryDelaysMs: [1, 1],
    fetch: async () => { calls++; return new Response('{}', { status: 500 }); } });
  await assert.rejects(down.execute(input, credential, context), /HTTP 500/);
  assert.equal(calls, 3);
});

test('provider permission and response size errors are surfaced', async () => {
  const { context, credential, input } = loggingInput();
  const denied = cloudLoggingOperation({ resourceType: 'cloud_function',
    fetch: async () => new Response('{"error":{"code":403,"message":"Permission denied"}}', { status: 403 }) });
  await assert.rejects(denied.execute(input, credential, context), /HTTP 403/);
  const huge = cloudLoggingOperation({ resourceType: 'cloud_function',
    fetch: async () => new Response(new Uint8Array(9 * 1024 * 1024)) });
  await assert.rejects(huge.execute(input, credential, context), /too large/);
});

test('a configured log view scopes the request to that view; agents cannot choose one', async () => {
  const { context, credential, input } = loggingInput();
  const bodies: any[] = [];
  const viewed = cloudLoggingOperation({ resourceType: 'cloud_function', logView: 'locations/global/buckets/_Default/views/checkout-errors',
    fetch: async (_url, init) => { bodies.push(JSON.parse(String(init?.body))); return Response.json({ entries: [] }); } });
  await viewed.execute(input, credential, context);
  assert.deepEqual(bodies[0].resourceNames, ['projects/ii-demo-checkout/locations/global/buckets/_Default/views/checkout-errors']);
  assert.equal((viewed.inputSchema as { additionalProperties: boolean }).additionalProperties, false);
  for (const logView of ['_Default/checkout-errors', 'locations/global/buckets/_Default/views/x/../../y', 'projects/other/locations/global/buckets/_Default/views/v'])
    assert.throws(() => cloudLoggingOperation({ resourceType: 'cloud_function', logView }), /Invalid log view/);
  assert.throws(() => cloudLoggingTool({ resourceType: 'gce_instance' as never }), /Unsupported resource type/);
});
