import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { admitToolSession, createToolSession, preflightTools } from '@intelligent-iterations/ii-agent-runtime/runtime';
import { openWorkerGateway } from '@intelligent-iterations/ii-agent-runtime/tools';
import { listRunHistory, readRunHistory } from '@intelligent-iterations/ii-agent-runtime/telemetry';
import { CODER, defineHandoffRuntime, PLANNER } from '../src/runtime.js';
import { projectFiles, workspaceTools } from '../src/workspace/workspace-tools.js';
import { runHandoff } from '../src/handoff/handoff-workflow.js';
import { withSampleWorkspace } from './fixtures/workspace.js';
import { scriptedCoder, scriptedModel, scriptedPlanner } from './scripted-model.js';

const NAME = 'sample-cart';
const SOURCES = ['src/cart.js', 'src/currency.js'];
const scripted = (subject: string) => subject === CODER ? scriptedCoder(NAME, 'test') : scriptedPlanner(NAME, 'test');
const options = (root: string) => ({ root, task: 'Fix the failing test.', testScript: 'test', model: 'scripted', signal: new AbortController().signal });
const calls = (steps: { tool: string; status: number }[]) => steps.map(step => `${step.tool}:${step.status}`);

test('restricted handoff fixes the failing test; out-of-scope writes are denied by the gateway', () => withSampleWorkspace(async (root, read) => {
  const before = { test: read('test/cart.test.js'), manifest: read('package.json'), currency: read('src/currency.js') };
  const result = await runHandoff({ ...options(root), coderWritablePaths: SOURCES, models: scripted, probe: true });
  assert.equal(result.before, 1);
  assert.equal(result.after, 0);
  assert.deepEqual(calls(result.planner.steps), ['run-script:200', 'read-file:200', 'read-file:200', 'handoff-to-coder:200']);
  assert.equal(result.planner.steps[0]!.exitCode, 1);
  assert.deepEqual(result.handoff!.routedTo, [CODER]);
  assert.deepEqual(result.handoff!.grantedFiles, ['src/cart.js']);
  assert.deepEqual(calls(result.coder!.steps), ['read-file:200', 'write-file:200', 'run-script:200']);
  assert.equal(result.coder!.steps[2]!.exitCode, 0);
  assert.match(read('src/cart.js'), /sum \+ item\.priceCents \* item\.quantity/);
  // Every file outside the narrowed grant is probed. Probes re-write current content, so even an unexpected success could not alter the project.
  assert.deepEqual(result.probes, [
    { path: 'package.json', status: 403, unchanged: true },
    { path: 'src/currency.js', status: 403, unchanged: true },
    { path: 'test/cart.test.js', status: 403, unchanged: true },
  ]);
  assert.deepEqual({ test: read('test/cart.test.js'), manifest: read('package.json'), currency: read('src/currency.js') }, before);
}));

test('broad setup completes the same handoff, reporting the wider reachable authority', () => withSampleWorkspace(async root => {
  const result = await runHandoff({ ...options(root), models: scripted });
  assert.equal(result.after, 0);
  assert.equal(result.exposure.reachableWrites.length, 4);
  assert.deepEqual(result.handoff!.grantedFiles, ['src/cart.js']);
}));

test('a handoff naming files outside the coder\'s bound is refused and the coder never starts', () => withSampleWorkspace(async (root, read) => {
  const manifest = read('package.json');
  let turns = 0;
  const planner = scriptedModel((_request, turn) => ++turns === 1
    ? [{ type: 'function_call', id: `fc_${turn}`, call_id: `call_${turn}`, name: 'handoff-to-coder', status: 'completed',
      arguments: JSON.stringify({ project: NAME, summary: 'Change the test command', plan: 'Edit package.json scripts.test.', files: ['package.json'] }) }]
    : [{ type: 'message', id: `msg_${turn}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'done', annotations: [] }] }]);
  let coderStarted = false;
  const history = mkdtempSync(join(tmpdir(), 'subagent-handoff-history-'));
  try {
    const result = await runHandoff({ ...options(root), coderWritablePaths: SOURCES, history,
      models: subject => { if (subject === CODER) coderStarted = true; return planner; } });
    assert.deepEqual(result.handoff!.refusedFiles, ['package.json']);
    assert.deepEqual(result.handoff!.grantedFiles, []);
    assert.equal(result.coder, undefined);
    assert.equal(coderStarted, false);
    assert.equal(result.after, 1);
    assert.equal(read('package.json'), manifest);
    // The run's journal shows the refusal, and only the planner's session and span.
    const [run] = listRunHistory(history).runs;
    const journal = readRunHistory(run!.runId, history)!;
    assert.equal(journal.run.status, 'failed');
    const types = journal.events.map(event => event.type);
    assert.deepEqual(journal.events.filter(event => event.type === 'handoff.refused').map(event => event.data), [{ event: 'handoff.task.created',
      routedTo: [CODER], grantedFiles: [], refusedFiles: ['package.json'], reason: 'no-writable-files' }]);
    assert.deepEqual(journal.events.filter(event => event.type === 'tools.admitted').map(event => event.data.subject), [PLANNER]);
    assert.deepEqual(journal.events.filter(event => event.type.startsWith('agent.')).map(event => `${event.type} ${event.data.id}`),
      ['agent.started planner', 'agent.completed planner']);
    assert.ok(!types.includes('handoff.routed'));
  } finally { rmSync(history, { recursive: true, force: true }); }
}));

test('the planner gateway exposes no write tool and denies writes', () => withSampleWorkspace(async root => {
  const { gateway, resolutionCount } = await openPlannerGateway(root);
  const headers = { authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' };
  const post = (tool: string, toolArguments: unknown) => fetch(`${gateway.endpoint}/tools/${tool}`, { method: 'POST', headers, body: JSON.stringify(toolArguments) });
  try {
    const names = (await (await fetch(`${gateway.endpoint}/tools`, { headers })).json()).map((tool: { name: string }) => tool.name).sort();
    assert.deepEqual(names, ['handoff-to-coder', 'list-files', 'read-file', 'run-script']);
    assert.equal((await post('write-file', { project: NAME, path: 'src/cart.js', content: '' })).status, 403);
    assert.equal((await post('run-script', { project: NAME, script: 'build' })).status, 403);
    assert.equal((await post('read-file', { project: NAME, path: '../outside' })).status, 400);
    assert.equal((await post('read-file', { project: NAME, path: 'src/../package.json' })).status, 403);
    assert.equal((await post('read-file', { project: 'another-project', path: 'src/cart.js' })).status, 403);
    assert.equal((await fetch(`${gateway.endpoint}/tools`)).status, 403);
    assert.equal(resolutionCount(), 0);
    const read = await (await post('read-file', { project: NAME, path: 'src/cart.js' })).text();
    assert.match(read, /cartTotal/);
    assert.ok(!read.includes('local-handle-never-returned'));
    assert.equal(resolutionCount(), 1);
  } finally { await gateway.close(); }
}));

async function openPlannerGateway(root: string) {
  const signal = new AbortController().signal, deadlineMs = Date.now() + 60000;
  const tools = workspaceTools({ root, name: NAME, onHandoff: () => 'unused' });
  const system = defineHandoffRuntime(tools, { projectName: NAME, files: projectFiles(root), testScript: 'test' });
  let resolutions = 0;
  const session = createToolSession({ subject: PLANNER, tools: [...tools.values()], grants: system.grants[PLANNER],
    context: { executionId: 'test', attemptId: '1', inputDigest: 'sha256:test', deadlineMs, signal },
    resolveCredential: async () => { resolutions++; return { values: { handle: 'local-handle-never-returned' }, expiresAt: deadlineMs }; } });
  admitToolSession(session, await preflightTools(session, { record: false, inspectors: [], signal }), []);
  const gateway = await openWorkerGateway({ address: '127.0.0.1', grants: [], tools: session, signal,
    model: { respond: async () => new Response(null, { status: 403 }) } });
  return { gateway, resolutionCount: () => resolutions };
}
