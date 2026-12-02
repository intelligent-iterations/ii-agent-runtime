import { type Intake, type PipelineEvent } from '../src/execution/pipeline-ports.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPipeline } from '../src/execution/factory-pipeline.js';
import { compileFactoryRuntime } from '../src/runtime.js';
import { fixture } from './pipeline-fixture.js';
import { boundPipelineOptions } from './pipeline-options-fixture.js';

test('the pipeline provisions and cleans only the supplied execution target', async () => {
  const compiled = compileFactoryRuntime(fixture());
  const calls: string[] = [];
  const task = { reference: 'request-1', label: 'Request 1', title: 'Test', body: 'Test' };
  const intake: Intake = {
    runId: 'run-1', attempt: 1, resource: 'test',
    authorize: async () => ({ allowed: true, reason: 'authorized', decision: {}, subjectId: 'request-1', inputDigest: 'sha256:' + 'a'.repeat(64), task }),
    confirm: async first => first,
    admit: async () => ({ allowed: true, reservationDigest: 'sha256:' + 'b'.repeat(64), reservation: { schemaVersion: 1,
      resource: 'test', subjectId: 'request-1', runId: 'run-1', attempt: 1, inputDigest: 'sha256:' + 'a'.repeat(64), policyDigest: compiled.setupDigest,
      createdAt: Date.now(), expiresAt: Date.now() + 60000, reservedMicrousd: 1 } }),
  };
  const outcome = await createPipeline(compiled, { ...boundPipelineOptions, trigger: { kind: 'custom', intake },
    host: { workParent: '/control/not-an-agent-host', executablePath: '/control/no-agent-tools' },
    executionTarget: { provision: async () => { calls.push('selected-target'); throw Error('Stop before checkout'); }, close: async () => { calls.push('selected-target-cleanup'); } },
  }).run();
  assert.equal(outcome.started, true);
  assert.equal(outcome.report.phase, 'provisioning');
  assert.deepEqual(calls, ['selected-target', 'selected-target-cleanup']);
  assert.ok(outcome.report.cleanup && (outcome.report.cleanup as Array<{ component: string; confirmed: boolean }>).some(entry => entry.component === 'provisioner' && entry.confirmed));
});

test('a pipeline runs once', async () => {
  const pipeline = createPipeline(compileFactoryRuntime(fixture()), { ...boundPipelineOptions, adapters: {
    github: { authorizeIssueTask: async () => { throw Error('Synthetic stop'); } } } });
  await pipeline.run();
  await assert.rejects(pipeline.run(), /runs once/);
});

test('a consumer brings its own intake, and the pipeline runs it like a built-in one', async () => {
  const calls: string[] = [];
  const task = { reference: 'chat-42', label: 'Request 42', title: 'Fix the sample', body: 'From a chat message' };
  const intake: Intake = {
    runId: 'chat-run-7', attempt: 1, resource: 'chat:workspace',
    authorize: async () => { calls.push('authorize'); return { allowed: true, reason: 'authorized', decision: {}, subjectId: 'chat:42', inputDigest: 'sha256:x', task }; },
    confirm: async first => first,
    admit: async () => { calls.push('admit'); return { allowed: false, reason: 'concurrency-limit' }; },
  };
  const events: PipelineEvent[] = [];
  const outcome = await createPipeline(compileFactoryRuntime(fixture()), { ...boundPipelineOptions, trigger: { kind: 'custom', intake } })
    .run({ onEvent: async event => { events.push(event); } });
  assert.deepEqual(calls, ['authorize', 'admit']);
  assert.deepEqual(events, [{ type: 'denied', reason: 'concurrency-limit', stage: 'admission' }]);
  assert.deepEqual([outcome.started, outcome.failed, outcome.report.status, outcome.report.runId, outcome.report.repository, outcome.report.billingMode],
    [false, false, 'denied', 'chat-run-7', 'example/project', 'none']);
  assert.deepEqual(outcome.report.cleanup, [{ component: 'github-tokens', confirmed: true }]);
});
