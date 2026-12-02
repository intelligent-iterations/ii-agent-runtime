import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyzeInvocations } from '@intelligent-iterations/ii-agent-runtime/runtime';
import { summarizeHandoffExposure } from './handoff-report.js';
import { CODER, defineHandoffRuntime, PLANNER, route, TASK_EVENT } from './runtime.js';
import { HANDOFF_EVENT } from './handoff/handoff-to-coder-tool.js';
import { projectFiles, workspaceTools } from './workspace/workspace-tools.js';
import { withSampleWorkspace } from '../test/fixtures/workspace.js';

const NAME = 'sample-cart';
const SOURCES = ['src/cart.js', 'src/currency.js'];

test('declared invokers drive routing: only matching events activate an agent', () => withSampleWorkspace(root => {
  const tools = workspaceTools({ root, name: NAME, onHandoff: () => 'unused' });
  const { catalog } = defineHandoffRuntime(tools, { projectName: NAME, files: projectFiles(root), testScript: 'test' });
  assert.deepEqual(route(catalog, TASK_EVENT, { project: NAME }), [PLANNER]);
  assert.deepEqual(route(catalog, HANDOFF_EVENT, { project: NAME }), [CODER]);
  assert.deepEqual(route(catalog, HANDOFF_EVENT, { project: 'another-project' }), []);
  assert.deepEqual(route(catalog, 'unrelated.event', { project: NAME }), []);
}));

test('analysis warns the planner can reach the coder\'s writes, and restriction shrinks that authority', () => withSampleWorkspace(root => {
  const files = projectFiles(root);
  assert.deepEqual(files, ['package.json', 'src/cart.js', 'src/currency.js', 'test/cart.test.js']);
  const tools = workspaceTools({ root, name: NAME, onHandoff: () => 'unused' });
  const exposure = (coderWritablePaths?: string[]) => summarizeHandoffExposure(analyzeInvocations(defineHandoffRuntime(tools,
    { projectName: NAME, files, testScript: 'test', ...(coderWritablePaths ? { coderWritablePaths } : {}) }).catalog));
  const broad = exposure(), restricted = exposure(SOURCES);
  assert.match(broad.message!, /planner can potentially activate coder via handoff-to-coder; write-file is indirectly reachable \(declared\)/);
  assert.equal(broad.directWrites, 0);
  assert.deepEqual(broad.reachableWrites, files);
  assert.equal(broad.notes.length, 2);
  // The handoff path remains; only the reachable authority shrinks.
  assert.match(restricted.message!, /planner can potentially activate coder/);
  assert.equal(restricted.directWrites, 0);
  assert.deepEqual(restricted.reachableWrites, SOURCES);
  assert.deepEqual(restricted.reachableScripts, ['test']);
  assert.deepEqual(restricted.notes, []);
  assert.throws(() => defineHandoffRuntime(tools, { projectName: NAME, files, testScript: 'test', coderWritablePaths: ['src/missing.js'] }), /existing project files/);
}));
