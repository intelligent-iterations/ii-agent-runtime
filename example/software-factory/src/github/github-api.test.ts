import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createGitHubApi, GitHubError } from './github-api.js';

test('HTTP boundary rejects oversized bodies, redirects and request amplification without exposing credentials', async testContext => {
  let count = 0;
  const server = createServer((request, response) => {
    count++;
    assert.equal(request.headers.authorization, 'Bearer synthetic-secret');
    if (request.url === '/large') { response.writeHead(200); response.end(JSON.stringify({ payload: 'x'.repeat(1000) })); }
    else if (request.url === '/redirect') { response.writeHead(302, { location: '/credential-leak' }); response.end(); }
    else { response.writeHead(200, { 'content-type': 'application/json' }); response.end('{"ok":true}'); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  testContext.after(() => new Promise<void>((resolve, reject) => { server.closeAllConnections(); server.close(error => error ? reject(error) : resolve()); }));
  const address = server.address(); assert.ok(address && typeof address === 'object');
  const transport: typeof fetch = (url, init) => fetch(`http://127.0.0.1:${address.port}${new URL(String(url)).pathname}`, init);
  const api = createGitHubApi({ credential: () => 'synthetic-secret', fetch: transport, maxRequests: 3, maxResponseBytes: 100 });
  assert.deepEqual((await api.request('GET', '/ok')).body, { ok: true });
  await assert.rejects(api.request('GET', '/large'), error => error instanceof GitHubError && error.code === 'RESPONSE_LIMIT');
  await assert.rejects(api.request('GET', '/redirect'), error => error instanceof GitHubError && !error.message.includes('synthetic-secret'));
  await assert.rejects(api.request('GET', '/ok'), /REQUEST_LIMIT/);
  assert.equal(count, 3);
  await assert.rejects(api.request('GET', '//other.example/path'), /INVALID_PATH/);
});

test('uncertain mutation failures are never automatically retried and raw transport errors are suppressed', async () => {
  let requests = 0;
  const api = createGitHubApi({ credential: () => 'synthetic-secret', fetch: async () => {
    requests++; throw Error('credential synthetic-secret included in provider error');
  } });
  await assert.rejects(api.request('POST', '/app-manifests/code/conversions'), error => error instanceof GitHubError && error.message === 'GitHub request failed (TRANSPORT)');
  assert.equal(requests, 1);
});

test('missing or unavailable credentials fail before fetch with a credential diagnostic', async () => {
  let calls = 0;
  for (const credential of [() => '', () => { throw Error('private provider output'); }]) {
    const api = createGitHubApi({ credential, fetch: async () => { calls++; throw Error('unexpected network'); } });
    await assert.rejects(api.request('GET', '/repos/example/project'), error => {
      assert.ok(error instanceof GitHubError);
      assert.equal(error.code, 'CREDENTIAL');
      assert.doesNotMatch(error.message, /private provider output/);
      return true;
    });
  }
  assert.equal(calls, 0);
});
