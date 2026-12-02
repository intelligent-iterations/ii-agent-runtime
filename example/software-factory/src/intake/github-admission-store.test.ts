import assert from 'node:assert/strict';
import { test } from 'node:test';
import { digest, reserveInvocationOrdered, type OrderedAdmissionStore, type Reservation } from '@intelligent-iterations/ii-agent-runtime/runtime';
import type { GitHubApi } from '../github/github-api.js';
import type { ConsumerIdentity } from '../hub/consumer-identity.js';
import { fixture } from '../../test/pipeline-fixture.js';
import { githubOrderedAdmissionStore } from './github-admission-store.js';

const consumer: ConsumerIdentity = { name: 'sample-app', displayName: 'Sample App' };
const control = { repository: 'example/control', repositoryId: 5, runId: 70, attempt: 1, workflowSha: 'a'.repeat(40) };

function memoryStore(): OrderedAdmissionStore & { records: Array<{ position: number; reservation: Reservation; admitted?: boolean }>; hidden: Set<number> } {
  const records: Array<{ position: number; reservation: Reservation; admitted?: boolean }> = [];
  const hidden = new Set<number>();
  let next = 100;
  return { records, hidden,
    append: async reservation => { records.push({ position: next, reservation }); return next++; },
    read: async () => records.filter(entry => !hidden.has(entry.position)).map(entry => ({ ...entry })),
    settle: async (position, admitted) => { records.find(entry => entry.position === position)!.admitted = admitted; } };
}
const instant = { sleep: async () => {} };

test('ordered admission lets concurrent launches agree without a lock, and a refused attempt can be retried', async () => {
  const limits = { ...fixture().limits, enabled: true, maxConcurrent: 1, maxRunsPerSubject: 2 };
  const input = (runId: string, subjectId: string, task = 'task') => ({ resource: 'example/control', subjectId, runId, attempt: 1, inputDigest: digest(task), policyDigest: digest('policy') });
  const now = Date.UTC(2026, 8, 30, 12);
  const store = memoryStore();
  assert.equal((await reserveInvocationOrdered(store, limits, input('1', 'issue:1'), now, instant)).allowed, true);
  assert.deepEqual(await reserveInvocationOrdered(store, limits, input('2', 'issue:2'), now + 1000, instant), { allowed: false, reason: 'concurrency-limit' });
  assert.deepEqual(store.records.map(entry => entry.admitted), [true, false], 'every launcher records its outcome');
  assert.equal((await reserveInvocationOrdered(store, limits, input('3', 'issue:2'), now + 30 * 60000, instant)).allowed, true,
    'the refused attempt does not count, so the same task runs once capacity frees');
  assert.deepEqual(await reserveInvocationOrdered(store, limits, input('4', 'issue:1'), now + 60 * 60000, instant), { allowed: false, reason: 'duplicate' });
  // Recorded outcomes stand even if the limits change: raising the limit does not revive a refused attempt as a duplicate.
  assert.equal((await reserveInvocationOrdered(store, { ...limits, maxConcurrent: 3, maxRunsPerSubject: 3 }, input('5', 'issue:2', 'edited'), now + 90 * 60000, instant)).allowed, true);
  assert.deepEqual(await reserveInvocationOrdered(store, { ...limits, enabled: false }, input('6', 'issue:6'), now, instant), { allowed: false, reason: 'disabled' });
  assert.equal(store.records.length, 5, 'a disabled policy writes nothing');
});

test('ordered admission refuses on doubt: an unsettled earlier attempt counts, and a late-visible one is caught by the second look', async () => {
  const limits = { ...fixture().limits, enabled: true, maxConcurrent: 1 };
  const input = (runId: string, subjectId: string) => ({ resource: 'example/control', subjectId, runId, attempt: 1, inputDigest: digest(subjectId), policyDigest: digest('policy') });
  const now = Date.UTC(2026, 8, 30, 12);
  const unsettled = memoryStore();
  unsettled.records.push({ position: 50, reservation: { ...input('9', 'issue:9'), schemaVersion: 1, createdAt: now, expiresAt: now + 1200000, reservedMicrousd: 1048000 } });
  assert.deepEqual(await reserveInvocationOrdered(unsettled, limits, input('1', 'issue:1'), now + 1000, instant), { allowed: false, reason: 'concurrency-limit' });
  const lagging = memoryStore();
  lagging.records.push({ position: 50, reservation: { ...input('9', 'issue:9'), schemaVersion: 1, createdAt: now, expiresAt: now + 1200000, reservedMicrousd: 1048000 } });
  lagging.hidden.add(50);
  const result = await reserveInvocationOrdered(lagging, limits, input('1', 'issue:1'), now + 1000, { sleep: async () => { lagging.hidden.clear(); } });
  assert.deepEqual(result, { allowed: false, reason: 'concurrency-limit' }, 'a record that appears only on the second look still refuses');
});

test('the GitHub admission store verifies its own issue run and orders reservations by deployment id', async () => {
  for (const fault of ['none', 'run', 'append', 'acknowledgement', 'history']) {
    const writes: unknown[] = [];
    const api: GitHubApi = { requests: 0, async request(method, path, body) {
      if (method === 'POST') {
        writes.push(body);
        if (fault === 'append') return { status: 500, requestId: null, body: {} };
        const request = body as Record<string, unknown>;
        assert.equal(request.environment, 'sample-app-reservations');
        return { status: 201, requestId: null, body: { id: 900 + writes.length, sha: control.workflowSha, creator: { login: 'github-actions[bot]' }, payload: fault === 'acknowledgement' ? {} : request.payload } };
      }
      if (path.includes('/actions/runs/')) return { status: 200, requestId: null, body: { id: 70, run_attempt: 1, status: fault === 'run' ? 'completed' : 'in_progress',
        head_sha: control.workflowSha, event: 'issues', repository: { id: 5 }, path: '.github/workflows/sample-app.yml' } };
      if (path.includes('/deployments?')) {
        if (fault === 'history') return { status: 503, requestId: null, body: [] };
        const task = new URL(`https://x${path}`).searchParams.get('task');
        return { status: 200, requestId: null, body: writes.map((write, index) => ({ id: 901 + index, ...(write as Record<string, unknown>), creator: { login: 'github-actions[bot]' } }) as Record<string, unknown>)
          .filter(entry => entry.task === task) };
      }
      throw Error(`Unexpected ${method} ${path}`);
    } };
    const operation = reserveInvocationOrdered(githubOrderedAdmissionStore(api, control, consumer), { ...fixture().limits, enabled: true }, {
      resource: control.repository, subjectId: 'issue:300', runId: '70', attempt: 1, inputDigest: digest('task'), policyDigest: digest('policy') }, Date.UTC(2026, 8, 30), instant);
    if (fault === 'none') {
      assert.equal((await operation).allowed, true);
      assert.deepEqual(writes.map(write => [(write as any).task, (write as any).payload.kind]), [['sample-app:reserve', 'sample-app-reservation'], ['sample-app:decide', 'sample-app-decision']]);
      assert.deepEqual([(writes[1] as any).payload.position, (writes[1] as any).payload.admitted], [901, true]);
    } else {
      await assert.rejects(operation, Error, fault);
      assert.equal(writes.length, fault === 'run' ? 0 : 1, fault);
    }
  }
});
