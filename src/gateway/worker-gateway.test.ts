import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openWorkerGateway } from './worker-gateway.js';
import { admitToolSession, preflightTools } from '../permissions/tool-preflight.js';
import { createGrant, createToolSession, defineTool, type ToolSession } from '../permissions/tool-session.js';

test('real gateway routes distinct repository credentials and denies unconfigured repositories, read-only pushes and caller-denied requests', async testContext => {
  const calls: Array<{ url: string; credential: string }> = [];
  const gateway = await openWorkerGateway({ address: '127.0.0.1', signal: new AbortController().signal,
    grants: ['target', 'library'].map((name, index) => ({ repository: `sample/${name}`, repositoryId: index + 1,
      token: `synthetic-${name}-credential`, expiresAt: new Date(Date.now() + 60000).toISOString(), permissions: { contents: index === 0 ? 'write' : 'read' } })),
    deniedRequests: [{ method: 'POST', path: '/github/sample/target/custom-operation' }],
    model: { respond: async () => new Response('synthetic model stream') },
    fetch: async (url, request) => {
      calls.push({ url: String(url), credential: (request?.headers as Record<string, string>).authorization! });
      return new Response('synthetic git payload', { headers: { 'content-type': 'application/x-git-upload-pack-advertisement' } });
    } });
  testContext.after(() => gateway.close());
  const headers = { authorization: `Bearer ${gateway.token}` };
  assert.equal((await fetch(`${gateway.endpoint}/git/sample/target.git/info/refs?service=git-upload-pack`)).status, 403);
  for (const name of ['target', 'library']) {
    const response = await fetch(`${gateway.endpoint}/git/sample/${name}.git/info/refs?service=git-upload-pack`, { headers });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'synthetic git payload');
  }
  assert.ok(calls[0]!.credential.includes(Buffer.from('x-access-token:synthetic-target-credential').toString('base64')));
  assert.ok(calls[1]!.credential.includes(Buffer.from('x-access-token:synthetic-library-credential').toString('base64')));
  for (const path of ['/git/sample/unconfigured.git/info/refs?service=git-upload-pack',
    '/git/sample/library.git/info/refs?service=git-receive-pack', '/github/sample/unconfigured/contents']) {
    assert.equal((await fetch(gateway.endpoint + path, { headers })).status, 403);
  }
  assert.equal((await fetch(`${gateway.endpoint}/github/sample/target/custom-operation`, { method: 'POST', headers, body: '{}' })).status, 403);
  assert.equal(calls.length, 2);
  assert.equal((await fetch(`${gateway.endpoint}/github/sample/target/custom-operation?view=all`, { method: 'POST', headers, body: '{}' })).status, 403);
  assert.equal((await fetch(`${gateway.endpoint}/github/SAMPLE/TARGET/custom-operation`, { method: 'POST', headers, body: '{}' })).status, 403);
  assert.equal(calls.length, 2, 'query parameters cannot bypass a denied path');
  assert.equal((await fetch(`${gateway.endpoint}/github/sample/target/custom-operation`, { headers })).status, 200);
  assert.equal(calls.length, 3, 'the caller rule applies only to its specified method');
  const response = await fetch(`${gateway.endpoint}/v1/responses`, { method: 'POST', headers, body: '{}' });
  assert.equal(await response.text(), 'synthetic model stream');
  assert.ok(!JSON.stringify(gateway.snapshot()).includes('credential'));
});

test('upstream exceptions never expose credentials and canceled runs cannot forward more requests', async testContext => {
  const controller = new AbortController();
  let calls = 0;
  const gateway = await openWorkerGateway({ address: '127.0.0.1', signal: controller.signal,
    grants: [{ repository: 'sample/target', repositoryId: 1, token: 'synthetic-sensitive-key',
      expiresAt: new Date(Date.now() + 60000).toISOString(), permissions: { contents: 'write' } }],
    model: { respond: async () => { calls++; throw Error('synthetic-sensitive-key'); } },
  });
  testContext.after(() => gateway.close());
  const headers = { authorization: `Bearer ${gateway.token}` };
  const response = await fetch(`${gateway.endpoint}/v1/responses`, { method: 'POST', headers, body: '{}' });
  assert.equal(response.status, 502);
  assert.ok(!(await response.text()).includes('sensitive-key'));
  controller.abort();
  assert.equal((await fetch(`${gateway.endpoint}/v1/responses`, { method: 'POST', headers, body: '{}' })).status, 403);
  assert.equal(calls, 1);
});

interface Recorded { source: string; type: string; data: Record<string, unknown> }
const recorder = (events: Recorded[]) => ({ record: (source: string, type: string, data: Record<string, unknown> = {}) => { events.push({ source, type, data }); } });
/** The recorded calls without what differs between runs, after checking that each start has its own completion. */
function decisions(events: Recorded[]) {
  const completed = events.filter(event => event.type === 'tool.completed');
  assert.deepEqual(events.filter(event => event.type === 'tool.started').map(event => event.data.callId), completed.map(event => event.data.callId));
  return completed.map(({ source, data: { callId, durationMs, ...decision } }) => {
    assert.equal(source, 'gateway'); assert.equal(typeof callId, 'string'); assert.ok(Number.isSafeInteger(durationMs));
    return decision;
  });
}

test('every repository call is recorded with the gateway decision, and model requests are left to their own session', async testContext => {
  const events: Recorded[] = [];
  const gateway = await openWorkerGateway({ address: '127.0.0.1', signal: new AbortController().signal, record: recorder(events),
    grants: [{ repository: 'acme/widgets', repositoryId: 1, token: 'synthetic-sensitive-key', expiresAt: new Date(Date.now() + 60000).toISOString(),
      permissions: { contents: 'read' } }],
    model: { respond: async () => new Response('synthetic model stream') },
    fetch: async url => new Response('synthetic payload', { status: String(url).endsWith('/missing') ? 404 : 200 }) });
  testContext.after(() => gateway.close());
  const headers = { authorization: `Bearer ${gateway.token}` };
  const status = async (path: string, method = 'GET') => (await fetch(gateway.endpoint + path, { method, headers, ...(method === 'GET' ? {} : { body: '{}' }) })).status;
  assert.equal(await status('/git/acme/widgets.git/info/refs?service=git-upload-pack'), 200);
  assert.equal(await status('/git/acme/billing.git/info/refs?service=git-upload-pack'), 403);
  assert.equal(await status('/git/acme/widgets.git/git-receive-pack', 'POST'), 403);
  assert.equal(await status('/github/acme/widgets/contents/README.md?ref=main'), 200);
  assert.equal(await status('/github/acme/widgets/missing'), 404);
  assert.equal(await status(`/github/acme/${gateway.token.slice(0, 64)}/contents`), 403);
  assert.equal(await status('/v1/responses', 'POST'), 200);
  assert.equal((await fetch(`${gateway.endpoint}/git/acme/widgets.git/info/refs?service=git-upload-pack`)).status, 403);
  assert.deepEqual(decisions(events), [
    { tool: 'readRepository', request: 'git fetch', repository: 'acme/widgets', verdict: 'allowed', status: 200 },
    { tool: 'readRepository', request: 'git fetch', repository: 'acme/billing', verdict: 'refused', status: 403 },
    { tool: 'writeRepository', request: 'git push', repository: 'acme/widgets', verdict: 'refused', status: 403 },
    { tool: 'readRepository', request: 'GET /contents/README.md', repository: 'acme/widgets', verdict: 'allowed', status: 200 },
    { tool: 'readRepository', request: 'GET /missing', repository: 'acme/widgets', verdict: 'failed', status: 404 },
    { tool: 'readRepository', request: 'GET /contents', repository: '(invalid repository)', verdict: 'refused', status: 403 },
  ]);
  assert.doesNotMatch(JSON.stringify(events), new RegExp(`sensitive-key|${gateway.token}`));
});

test('every tool call is recorded by its resource fields, never by its other arguments or its result, and so is any other refused request', async testContext => {
  const events: Recorded[] = [];
  const session = fileSession();
  admitToolSession(session, await preflightTools(session, { record: false, inspectors: [], signal: new AbortController().signal }), []);
  const gateway = await openWorkerGateway({ address: '127.0.0.1', signal: new AbortController().signal, grants: [], tools: session, record: recorder(events),
    model: { respond: async () => new Response('synthetic model stream') } });
  testContext.after(() => gateway.close());
  const call = async (name: string, input: unknown) => (await fetch(`${gateway.endpoint}/tools/${name}`, { method: 'POST',
    headers: { authorization: `Bearer ${gateway.token}` }, body: JSON.stringify(input) })).status;
  assert.equal(await call('read-file', { path: 'welcome.txt', note: 'private argument' }), 200);
  assert.equal(await call('read-file', { path: 'private-notes.txt', note: 'private argument' }), 403);
  assert.equal(await call('read-file', { path: 'sk-synthetic0123456789', note: 'private argument' }), 403);
  assert.equal(await call('read-file', { path: 'welcome.txt' }), 400);
  assert.equal(await call('delete-file', { path: 'welcome.txt' }), 403);
  const send = async (path: string, options: RequestInit = {}) => (await fetch(gateway.endpoint + path, { ...options,
    headers: { authorization: `Bearer ${gateway.token}` } })).status;
  assert.equal(await send('/tools/read-file', { method: 'POST', body: 'private argument, not JSON' }), 502);
  assert.equal(await send('/github/acme/widgets/issues', { method: 'POST', body: '{}' }), 403);
  assert.equal(await send('/admin/keys?secret=private-argument'), 403);
  assert.equal(await send('/tools'), 200);
  assert.equal(await send('/v1/models'), 403);
  assert.deepEqual(decisions(events), [
    { tool: 'read-file', path: 'welcome.txt', verdict: 'allowed', status: 200 },
    { tool: 'read-file', path: 'private-notes.txt', verdict: 'refused', status: 403 },
    { tool: 'read-file', path: '(invalid path)', verdict: 'refused', status: 403 },
    { tool: 'read-file', path: 'welcome.txt', verdict: 'failed', status: 400 },
    { tool: 'delete-file', verdict: 'refused', status: 403 },
    { tool: 'read-file', verdict: 'failed', status: 502 },
    { tool: 'writeRepository', request: 'POST /issues', repository: 'acme/widgets', verdict: 'refused', status: 403 },
    { tool: 'otherRequest', request: 'GET /admin/keys', verdict: 'refused', status: 403 },
  ]);
  assert.doesNotMatch(JSON.stringify(events), /private.argument|synthetic result|sk-synthetic|test-only-handle/);
});

function fileSession(): ToolSession {
  const tool = defineTool({ name: 'read-file', credential: { provider: 'local', resource: 'files', key: 'none', assignment: 'agent:test' },
    operation: { provider: 'local', id: 'files.read', description: 'Read one file.', resourceFields: ['path'],
      inputSchema: { type: 'object', additionalProperties: false, required: ['path', 'note'],
        properties: { path: { type: 'string', maxLength: 200 }, note: { type: 'string', maxLength: 200 } } },
      execute: async () => ({ content: 'synthetic result' }) } });
  return createToolSession({ subject: 'agent:test', tools: [tool], grants: [createGrant({ subject: 'agent:test', tool, resources: { path: ['welcome.txt'] } })],
    context: { executionId: 'test', attemptId: '1', inputDigest: 'sha256:test', deadlineMs: Date.now() + 30000, signal: new AbortController().signal },
    resolveCredential: async () => ({ values: { access: 'test-only-handle' }, expiresAt: Date.now() + 30000 }) });
}
