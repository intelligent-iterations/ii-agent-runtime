import assert from 'node:assert/strict';
import { test } from 'node:test';
import { githubEvidenceCollector } from './workflow-evidence.js';

test('GitHub collector pins workflow reads to a commit and never follows caller-controlled download URLs', async () => {
  const calls: string[] = [];
  const sha = 'a'.repeat(40);
  const collector = githubEvidenceCollector({ token: async () => 'test-read-only-key', fetch: async (url, init) => {
    calls.push(String(url));
    assert.equal((init!.headers as any).authorization, 'Bearer test-read-only-key');
    assert.equal(init!.redirect, 'error');
    const path = new URL(String(url)).pathname;
    if (path.endsWith('/actions/permissions')) return Response.json({ enabled: true });
    if (path.includes('/commits/')) return Response.json({ sha });
    if (path.endsWith('/contents/.github/workflows')) return Response.json([
      { type: 'file', path: '.github/workflows/build.yml', download_url: 'https://attacker.invalid/steal' },
    ]);
    return Response.json({ encoding: 'base64', content: Buffer.from('on: push\njobs:\n  build:\n    steps:\n      - run: echo test\n').toString('base64') });
  } });
  const result = await collector('org/repo', 'agent/work', new AbortController().signal);
  assert.equal(result.complete, true);
  assert.equal(result.workflows.length, 1);
  assert.ok(calls.every(url => url.startsWith('https://api.github.com/')));
  assert.ok(calls.filter(url => url.includes('/contents/')).every(url => url.endsWith(`?ref=${sha}`)));
  assert.ok(!JSON.stringify(result).includes('test-read-only-key'));
});

test('GitHub collector distinguishes missing workflows from authorization failures', async () => {
  const collector = githubEvidenceCollector({ token: async () => 'test-key', fetch: async () => new Response('{}', { status: 403 }) });
  await assert.rejects(collector('org/repo', 'main', new AbortController().signal), /evidence unavailable/);
});
