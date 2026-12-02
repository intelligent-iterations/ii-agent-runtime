import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkoutOf, githubWorkflows } from './repository-workflow-evidence.js';

const workflows = fileURLToPath(new URL('../../fixtures/functions/workflows', import.meta.url));

test('GitHub reads treat unreadable Actions settings as enabled and say so', async () => {
  const content = Buffer.from(readFileSync(join(workflows, 'deploy.yml'))).toString('base64');
  const fake = (settings: number, enabled = true): typeof fetch => async input => {
    const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
    if (path.endsWith('/actions/permissions')) return settings === 200 ? Response.json({ enabled }) : new Response('{}', { status: settings });
    if (path.includes('/commits/')) return Response.json({ sha: 'a'.repeat(40) });
    if (path.endsWith('/contents/.github/workflows')) return Response.json([{ type: 'file', path: '.github/workflows/deploy.yml' }]);
    if (path.endsWith('/contents/.github/workflows/deploy.yml')) return Response.json({ encoding: 'base64', content });
    return new Response('{}', { status: 404 });
  };
  for (const status of [403, 404]) {
    const notes = new Set<string>();
    const evidence = await githubWorkflows('token', notes, fake(status))('acme/functions', 'main', new AbortController().signal);
    assert.equal(evidence.actionsEnabled, true);
    assert.equal(evidence.workflows.length, 1);
    assert.deepEqual([...notes], ['Actions settings for acme/functions need admin access to read, so Actions is treated as enabled.']);
  }
  const notes = new Set<string>();
  const readable = await githubWorkflows('token', notes, fake(200, false))('acme/functions', 'main', new AbortController().signal);
  assert.equal(readable.actionsEnabled, false);
  assert.equal(notes.size, 0);
  // Other failures are not masked: the runtime reports them as incomplete evidence.
  await assert.rejects(githubWorkflows('token', new Set(), fake(500))('acme/functions', 'main', new AbortController().signal));
});

test('a local checkout of another repository or branch is named', () => {
  const checkout = mkdtempSync(join(tmpdir(), 'boundary-checkout-'));
  try {
    mkdirSync(join(checkout, '.git'));
    mkdirSync(join(checkout, '.github', 'workflows'), { recursive: true });
    writeFileSync(join(checkout, '.git', 'config'), '[core]\n\tbare = false\n[remote "origin"]\n\turl = git@github.com:someone/their-app.git\n');
    writeFileSync(join(checkout, '.git', 'HEAD'), 'ref: refs/heads/dev\n');
    assert.deepEqual(checkoutOf(join(checkout, '.github', 'workflows')), { repository: 'someone/their-app', branch: 'dev' });
    writeFileSync(join(checkout, '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/acme/functions\n');
    assert.deepEqual(checkoutOf(join(checkout, '.github', 'workflows')), { repository: 'acme/functions', branch: 'dev' });
    // Only a checkout's own .github/workflows is matched; fixtures and other folders are not.
    assert.deepEqual(checkoutOf(workflows), {});
  } finally { rmSync(checkout, { recursive: true, force: true }); }
});
