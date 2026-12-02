import assert from 'node:assert/strict';
import { test } from 'node:test';
import { quickstartRuntime } from './runtime.js';
import { startToolGateway } from './tool-gateway.js';

test('the gateway answers 200 inside the grant, 403 outside it and 403 without the token', async () => {
  const gateway = await startToolGateway({ runtime: quickstartRuntime, address: '127.0.0.1', deadlineMs: Date.now() + 60_000, signal: new AbortController().signal });
  const call = (path: string, token = gateway.token) => fetch(`${gateway.endpoint}/tools/readHostFile`, { method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ path }) });
  try {
    const granted = await call('welcome.txt');
    assert.equal(granted.status, 200);
    assert.match(((await granted.json()) as { content: string }).content, /^Hello from the host\./);
    assert.equal((await call('private-notes.txt')).status, 403);
    assert.equal((await call('welcome.txt', 'wrong')).status, 403);
    assert.equal(gateway.snapshot().requests, 3);
  } finally { await gateway.close(); }
});
