import assert from 'node:assert/strict';
import test from 'node:test';
import { gatewayCallObserver } from './gateway-call-recorder.js';

test('an argument that a grant restricts is recorded when it is a plain reference, and left out when it is content', async () => {
  const events: Record<string, unknown>[] = [];
  const observe = gatewayCallObserver(() => ({ record: (_source, _type, data = {}) => { events.push(data); } }), 'run-token');
  const restrictedArguments = { script: 'test', content: 'line one\nline two', key: 'run-token', mode: undefined };
  await observe({ tool: 'run-script', target: { project: 'sample' }, restrictedArguments }, async () => new Response('ok'));
  const { callId, ...asked } = events[0]!;
  assert.deepEqual([typeof callId, asked], ['string', { project: 'sample', script: 'test', tool: 'run-script' }]);
});

test('a resource field cannot replace the recorded tool, call ID or verdict', async () => {
  const events: Record<string, unknown>[] = [];
  const observe = gatewayCallObserver(() => ({ record: (_source, _type, data = {}) => { events.push(data); } }), 'run-token');
  const target = { tool: 'somethingElse', callId: 'chosen-by-worker', verdict: 'refused', status: 'x', path: 'welcome.txt' };
  await observe({ tool: 'readFile', target }, async () => new Response('ok'));
  const [started, completed] = events;
  assert.equal(started!.tool, 'readFile');
  assert.notEqual(started!.callId, 'chosen-by-worker');
  assert.equal(completed!.callId, started!.callId);
  assert.deepEqual([completed!.tool, completed!.verdict, completed!.status, completed!.path], ['readFile', 'allowed', 200, 'welcome.txt']);
});

test('a value that looks like a credential is never recorded, and an object is not read as text', async () => {
  const credentials = ['sk-' + 'a'.repeat(20), 'ghp_' + 'a'.repeat(36), 'github_pat_' + 'a'.repeat(30), 'glpat-' + 'a'.repeat(20), 'AKIA' + 'A'.repeat(16),
    'AIza' + 'a'.repeat(35), 'ya29.' + 'a'.repeat(20), 'xoxb-' + '1'.repeat(12), 'npm_' + 'a'.repeat(36), 'sk_live_' + 'a'.repeat(24),
    'xapp-' + '1'.repeat(12), 'dop_v1_' + 'a'.repeat(64), 'hf_' + 'a'.repeat(34), `SG.${'a'.repeat(22)}.${'b'.repeat(43)}`, 'TOKEN_ghp_' + 'a'.repeat(36),
    `eyJ${'a'.repeat(20)}.${'b'.repeat(20)}.c`, 'https://user:password@host/file'];
  const paths: unknown[] = [...credentials, ...credentials.map(value => `notes/${value}`), { toString: 1 }, { path: 'nested' }];
  const ordinary = ['docs/readme.md', 'task-list/desk-plan.md', 'https://example.com/a:b', 'AsiaPacificRegionalTeam2026', 'shelf_life_of_fresh_vegetables.md', 42];
  const recorded: unknown[] = [];
  const observe = gatewayCallObserver(() => ({ record: (_source, type, data = {}) => { if (type === 'tool.started') recorded.push(data.path); } }), 'run-token');
  for (const path of [...paths, ...ordinary]) await observe({ tool: 'readFile', target: { path } }, async () => new Response('ok'));
  assert.deepEqual(recorded, [...paths.map(() => '(invalid path)'), ...ordinary.map(String)]);
});

test('a recorder that fails does not change the answer to a call', async () => {
  let calls = 0;
  const observe = gatewayCallObserver(() => ({ record: () => { throw Error('disk full'); } }), 'run-token');
  const response = await observe({ tool: 'writeFile', target: { path: 'a.txt' } }, async () => { calls++; return new Response('written'); });
  assert.deepEqual([await response.text(), calls], ['written', 1]);
});
