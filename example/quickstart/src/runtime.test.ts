import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { quickstartRuntime } from './runtime.js';

test('the worker image is pinned by digest and limits are set', () => {
  const { worker } = quickstartRuntime;
  assert.match(worker.image, /@sha256:[a-f0-9]{64}$/);
  assert.ok(worker.cpu > 0 && worker.memoryMiB > 0 && worker.timeoutSeconds > 0);
});

test('the granted files and the agent source exist', () => {
  for (const path of quickstartRuntime.tool.grantedPaths) assert.ok(existsSync(`${quickstartRuntime.tool.directory}/${path}`), path);
  assert.ok(existsSync(`${quickstartRuntime.agent.sourceDirectory}/agent.mjs`));
});
