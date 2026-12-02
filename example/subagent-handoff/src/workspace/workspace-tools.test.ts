import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { projectFiles } from './workspace-tools.js';
import { withSampleWorkspace } from '../../test/fixtures/workspace.js';

test('agents never see hidden or key files at any depth', () => withSampleWorkspace(root => {
  for (const path of ['apps/api/.env', '.github/workflows/ci.yml', 'certs/server.pem', 'src/.cache/x.js']) {
    mkdirSync(join(root, path, '..'), { recursive: true }); writeFileSync(join(root, path), 'secret');
  }
  assert.deepEqual(projectFiles(root), ['package.json', 'src/cart.js', 'src/currency.js', 'test/cart.test.js']);
}));
