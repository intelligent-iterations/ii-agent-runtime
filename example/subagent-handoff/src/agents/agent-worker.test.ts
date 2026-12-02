import { test } from 'node:test';
import assert from 'node:assert/strict';
import { agentEnvironment } from './agent-worker.js';

test('the agent worker inherits only PATH', () => {
  assert.deepEqual(Object.keys(agentEnvironment()), ['PATH']);
});
