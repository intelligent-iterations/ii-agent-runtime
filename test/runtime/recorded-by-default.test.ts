import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, afterEach, test } from 'node:test';
import { compileConfiguration } from '../../src/configuration/runtime-configuration.js';
import { createExecutionTarget, executionServices, workerResources, type ExecutionTarget, type Worker } from '../../src/public-api/pipeline.js';
import { admitToolSession, createGrant, createToolSession, defineTool, preflightTools, runTelemetry, withRunTelemetry } from '../../src/public-api/runtime.js';
import { listRunHistory, readRunHistory } from '../../src/public-api/telemetry.js';
import { openWorkerGateway } from '../../src/public-api/tools.js';
import { fixture } from '../runtime-fixture.js';

// Nothing in these tests passes a recorder, a journal or a directory unless it says so.

const signal = new AbortController().signal;
let history: string;
let outside: string | undefined;

beforeEach(() => {
  outside = process.env.II_RUNTIME_HISTORY_DIR;
  history = mkdtempSync(join(tmpdir(), 'recorded-by-default-'));
  process.env.II_RUNTIME_HISTORY_DIR = history;
});
afterEach(() => {
  if (outside === undefined) delete process.env.II_RUNTIME_HISTORY_DIR;
  else process.env.II_RUNTIME_HISTORY_DIR = outside;
  rmSync(history, { recursive: true, force: true });
});

const recordedRuns = () => listRunHistory(history).runs.map(run => readRunHistory(run.runId, history)!).reverse();
const typesOf = (record: ReturnType<typeof recordedRuns>[number]) => record.events.map(event => event.type);

function fileSession(subject = 'reader') {
  const tool = defineTool({ name: 'read-file', credential: { provider: 'local', resource: 'files', key: 'none', assignment: 'reader' },
    operation: { provider: 'local', id: 'files.read', description: 'Read one file.', resourceFields: ['path'],
      inputSchema: { type: 'object', additionalProperties: false, required: ['path'], properties: { path: { type: 'string', maxLength: 200 } } },
      execute: async () => ({ content: 'contents' }) } });
  return createToolSession({ subject, tools: [tool], grants: [createGrant({ subject, tool, resources: { path: ['welcome.txt'] } })],
    context: { executionId: 'test', attemptId: '1', inputDigest: 'sha256:test', deadlineMs: Date.now() + 30_000, signal },
    resolveCredential: async () => ({ values: { access: 'test-only-handle' }, expiresAt: Date.now() + 30_000 }) });
}

async function admittedSession(subject?: string) {
  const session = fileSession(subject);
  return admitToolSession(session, await preflightTools(session, { inspectors: [], signal }), []);
}

/** A model session with usage totals, like the SDK's own. */
const model = { respond: async () => new Response('synthetic model stream'),
  snapshot: () => ({ generationRequests: 2, reportedRequests: 2, usageComplete: true, reservedMicrousd: 40, usage: { inputTokens: 10, outputTokens: 5 } }) };

const read = async (gateway: { endpoint: string; token: string }, path: string) => (await fetch(`${gateway.endpoint}/tools/read-file`,
  { method: 'POST', headers: { authorization: `Bearer ${gateway.token}` }, body: JSON.stringify({ path }) })).status;

/** Stands in for a container: everything but the machine is the SDK's own code. */
function localTarget(overrides: Partial<Worker> = {}): ExecutionTarget {
  return {
    provision: async () => ({ workspace: '/workspace', run: async () => 'done', load: async () => {},
      setup: async () => ({ exitCode: 0, seconds: 0, timedOut: false }),
      isolate: async () => ({ address: '127.0.0.1', connect: async () => {}, close: async () => {} }), ...overrides }),
    close: async () => {},
  };
}

const agentCommand = { command: 'node', args: ['private-argument.mjs'], input: 'private input', timeoutMs: 1000, maxOutputBytes: 1000 };

/** What the guide shows: provision, isolate, open a gateway, connect, run the agent, close. The calls stand in for the agent's. */
async function runAgent(paths: readonly string[], subject?: string, settings: { history?: boolean } = {}) {
  const compiled = compileConfiguration({ ...fixture(), ...settings });
  const target = createExecutionTarget(compiled, { executionTarget: localTarget() });
  try {
    const worker = await target.provision(workerResources(compiled));
    const isolation = await worker.isolate();
    const gateway = await openWorkerGateway({ address: isolation.address, grants: [], tools: await admittedSession(subject), model, signal });
    await isolation.connect(gateway.port);
    const statuses: number[] = [];
    for (const path of paths) statuses.push(await read(gateway, path));
    await worker.run(agentCommand);
    await gateway.close();
    return statuses;
  } finally { await target.close(); }
}

test('a worker and its gateway are one recorded run, with no recording set up', async () => {
  assert.deepEqual(await runAgent(['welcome.txt', 'private-notes.txt']), [200, 403]);
  const runs = recordedRuns();
  assert.equal(runs.length, 1);
  const [record] = runs;
  const { runtime, status, harness, limits, worker } = record!.run;
  assert.deepEqual([runtime, status, harness?.name, limits?.maxModelRequests, worker?.memoryMiB], ['sample-agent', 'ended', 'codex', 20, 2048]);
  assert.deepEqual(typesOf(record!), ['deployment.target', 'deployment.isolated', 'preflight.completed', 'tools.admitted',
    'tool.started', 'tool.completed', 'tool.started', 'tool.completed', 'agent.started', 'agent.completed', 'model.usage', 'gateway.usage']);
  assert.doesNotMatch(JSON.stringify(record), /private-argument|private input/);
  assert.deepEqual(record!.events.filter(event => event.type === 'tool.completed').map(event => [event.data.path, event.data.verdict]),
    [['welcome.txt', 'allowed'], ['private-notes.txt', 'refused']]);
  assert.deepEqual(record!.events[0]!.data, { hosting: 'github', isolation: 'docker' });
});

test('runs at the same time keep their own calls', async () => {
  await Promise.all([runAgent(['welcome.txt'], 'one'), runAgent(['private-notes.txt', 'private-notes.txt'], 'two')]);
  const calls = recordedRuns().map(record => [
    (record.events.find(event => event.type === 'tools.admitted')!.data as { subject: string }).subject,
    record.events.filter(event => event.type === 'tool.completed').map(event => event.data.verdict)]);
  assert.deepEqual(calls.sort(), [['one', ['allowed']], ['two', ['refused', 'refused']]]);
});

test('a gateway with a worker of another kind opens a run at its first request, named after its subject', async () => {
  const gateway = await openWorkerGateway({ address: '127.0.0.1', grants: [], tools: await admittedSession('log-reader'), model, signal });
  assert.equal(recordedRuns().length, 0, 'a gateway nobody used is not a run');
  await read(gateway, 'welcome.txt');
  await gateway.close();
  const [record, ...others] = recordedRuns();
  assert.deepEqual([others.length, record!.run.runtime, record!.run.status], [0, 'log-reader', 'ended']);
  assert.deepEqual(typesOf(record!), ['preflight.completed', 'tools.admitted', 'tool.started', 'tool.completed', 'model.usage', 'gateway.usage']);
});

test('a refused admission outside a run is recorded as a denied run', async () => {
  const session = fileSession();
  const report = await preflightTools(session, { inspectors: [], signal });
  assert.throws(() => admitToolSession(session, report), /PREFLIGHT_REQUIREMENT_UNMET/);
  const [record, ...others] = recordedRuns();
  assert.deepEqual([others.length, record!.run.runtime, record!.run.status, typesOf(record!)],
    [0, 'reader', 'denied', ['preflight.completed', 'admission.denied']]);
});

test('a worker that never starts is recorded as a failed run', async () => {
  const compiled = compileConfiguration(fixture());
  const target = createExecutionTarget(compiled, { executionTarget: { ...localTarget(), provision: async () => { throw Error('No machine'); } } });
  await assert.rejects(target.provision(workerResources(compiled)), /No machine/);
  await target.close();
  assert.deepEqual(recordedRuns().map(record => record.run.status), ['failed']);
});

test('an agent is a command in the isolated worker: preparation is not, a failed one fails, and an application names its own', async () => {
  const compiled = compileConfiguration(fixture());
  const agents = async (named: boolean) => {
    const outcomes = [async () => 'prepared', async () => 'done', async () => { throw Error('Agent crashed'); }];
    const target = createExecutionTarget(compiled, { executionTarget: localTarget({ run: () => outcomes.shift()!() }) });
    const runtime = named ? 'named-agents' : 'unnamed-agents';
    await withRunTelemetry({}, { runtime }, async run => {
      const worker = await target.provision(workerResources(compiled));
      await worker.run(agentCommand);
      await worker.isolate();
      if (named) run.record('supervisor', 'agent.started', { id: 'planner' });
      await worker.run(agentCommand);
      await assert.rejects(worker.run(agentCommand), /Agent crashed/);
      await target.close();
    });
    return recordedRuns().find(record => record.run.runtime === runtime)!.events.filter(event => event.type.startsWith('agent.')).map(event => `${event.type} ${event.data.id}`);
  };
  assert.deepEqual(await agents(false), ['agent.started agent-1', 'agent.completed agent-1', 'agent.started agent-2', 'agent.failed agent-2']);
  assert.deepEqual(await agents(true), ['agent.started planner']);
});

test('a process that exits without closing its worker still ends the run', () => {
  const module = JSON.stringify(new URL('../../src/execution/recorded-target.ts', import.meta.url).href);
  for (const exitCode of [0, 3]) {
    const script = `import { recordedTarget } from ${module};
      await recordedTarget({ provision: async () => ({}), close: async () => {} }, {}).provision({ image: 'example', cpu: 1, memoryMiB: 1, timeoutSeconds: 1, configurationDigest: 'x' });
      process.exit(${exitCode});`;
    assert.equal(spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', script], { encoding: 'utf8' }).status, exitCode);
  }
  assert.deepEqual(recordedRuns().map(record => record.run.status).sort(), ['ended', 'failed']);
});

test('a history that cannot be written is reported once and never affects a call', async () => {
  const file = join(history, 'not-a-directory');
  writeFileSync(file, '');
  process.env.II_RUNTIME_HISTORY_DIR = file;
  const warnings: string[] = [];
  const warned = (warning: Error & { code?: string }) => { if (warning.code === 'RUN_HISTORY_WRITE_FAILED') warnings.push(warning.message); };
  process.on('warning', warned);
  try {
    const gateway = await openWorkerGateway({ address: '127.0.0.1', grants: [], tools: await admittedSession(), model, signal });
    assert.deepEqual([await read(gateway, 'welcome.txt'), await read(gateway, 'private-notes.txt')], [200, 403]);
    await gateway.close();
    assert.equal(warnings.length, 1);
  } finally { process.off('warning', warned); }
});

test('withRunTelemetry needs no destination: everything inside joins its run, and the usage an application observes is counted once', async () => {
  for (const observed of [false, true]) {
    await withRunTelemetry({}, { runtime: 'wrapped' }, async run => {
      if (observed) run.observeModel(model.snapshot);
      await runAgent(['welcome.txt']);
    });
  }
  const runs = recordedRuns();
  assert.deepEqual(runs.map(record => [record.run.runtime, record.run.status]), [['wrapped', 'succeeded'], ['wrapped', 'succeeded']]);
  for (const record of runs) {
    assert.deepEqual(typesOf(record), ['deployment.target', 'deployment.isolated', 'preflight.completed', 'tools.admitted', 'tool.started', 'tool.completed',
      'agent.started', 'agent.completed', 'model.usage', 'gateway.usage']);
    assert.equal(record.events.find(event => event.type === 'model.usage')!.data.generationRequests, 2);
  }
});

test('each model request is recorded in the run of the gateway that answers it', async () => {
  const limits = { maxModelRequests: 3, maxInputTokensPerRequest: 1000, maxOutputTokensPerRequest: 100, maxModelCostMicrousdPerRun: 600,
    inputMicrousdPerMillionTokens: 1_000_000, outputMicrousdPerMillionTokens: 2_000_000 };
  const session = executionServices.codexModelGateway({ model: 'synthetic-model', apiKey: () => 'synthetic-upstream-key', limits, signal,
    fetch: async url => String(url).endsWith('/input_tokens') ? Response.json({ object: 'response.input_tokens', input_tokens: 100 })
      : new Response('data: {"type":"response.completed"}\n\n', { headers: { 'content-type': 'text/event-stream' } }) });
  const gateway = await openWorkerGateway({ address: '127.0.0.1', grants: [], tools: await admittedSession(), model: session, signal });
  const response = await fetch(`${gateway.endpoint}/v1/responses`, { method: 'POST', headers: { authorization: `Bearer ${gateway.token}` },
    body: JSON.stringify({ model: 'synthetic-model', input: [{ role: 'user', content: 'private prompt' }] }) });
  assert.match(await response.text(), /response.completed/);
  await gateway.close();
  const [record] = recordedRuns();
  assert.deepEqual(typesOf(record!), ['preflight.completed', 'tools.admitted', 'model.request.started', 'model.request.completed', 'model.usage', 'gateway.usage']);
  assert.equal(record!.events.find(event => event.type === 'model.usage')!.data.reservedMicrousd, 300);
  assert.doesNotMatch(JSON.stringify(record), /private prompt|synthetic-upstream-key/);
});

test('a gateway given no recorder uses the journal its session was admitted in', async () => {
  const types: string[] = [];
  const session = fileSession();
  admitToolSession(session, await preflightTools(session, { record: { record: (_source, type) => { types.push(type); } }, inspectors: [], signal }), []);
  const gateway = await openWorkerGateway({ address: '127.0.0.1', grants: [], tools: session, model, signal });
  await read(gateway, 'welcome.txt');
  await gateway.close();
  assert.deepEqual(types, ['preflight.completed', 'tools.admitted', 'tool.started', 'tool.completed']);
  assert.equal(recordedRuns().length, 0);
});

test('recording stays off when it is turned off', async () => {
  await withRunTelemetry(runTelemetry({ history: false }), { runtime: 'private' }, () => runAgent(['welcome.txt']));
  const session = fileSession();
  admitToolSession(session, await preflightTools(session, { record: false, inspectors: [], signal }), []);
  const gateway = await openWorkerGateway({ address: '127.0.0.1', grants: [], tools: session, model, signal });
  await read(gateway, 'welcome.txt');
  await gateway.close();
  process.env.II_RUNTIME_HISTORY_DISABLED = '1';
  try { await runAgent(['welcome.txt']); } finally { delete process.env.II_RUNTIME_HISTORY_DISABLED; }
  assert.equal(recordedRuns().length, 0);
});

test('a configuration with history off keeps no record of its worker, its gateway or its wrapped run', async () => {
  assert.deepEqual(await runAgent(['welcome.txt', 'private-notes.txt'], undefined, { history: false }), [200, 403]);
  const configuration = { ...fixture(), history: false };
  await withRunTelemetry({}, { runtime: 'private', configuration }, async run => {
    run.record('application', 'application.step');
    await runAgent(['welcome.txt']);
    const session = fileSession();
    const report = await preflightTools(session, { inspectors: [], signal });
    assert.throws(() => admitToolSession(session, report), /PREFLIGHT_REQUIREMENT_UNMET/);
  });
  // Off in the configuration wins over a directory the code names, and the summary line is a separate choice.
  const file = join(history, 'summary.jsonl');
  await withRunTelemetry(runTelemetry({ file, history }), { runtime: 'private', configuration }, () => runAgent(['welcome.txt'], undefined, { history: false }));
  const summary = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual([summary.runtime, summary.status, summary.modelUsage[0].generationRequests], ['private', 'succeeded', 2]);
  rmSync(file);
  assert.equal(recordedRuns().length, 0);

  await runAgent(['welcome.txt'], undefined, { history: true });
  assert.equal(recordedRuns().length, 1, 'history: true is the default');
});

test('with history off in the configuration, a recorder the application passes is still used and an export is refused', async () => {
  const compiled = compileConfiguration({ ...fixture(), history: false });
  const types: string[] = [];
  const target = createExecutionTarget(compiled, { executionTarget: localTarget() });
  const worker = await target.provision(workerResources(compiled), { signal, deadlineMs: Date.now() + 30_000,
    record: { record: (_source, type) => { types.push(type); } } });
  await worker.isolate();
  await target.close();
  assert.deepEqual(types, ['deployment.target', 'deployment.isolated']);
  const otlp = { env: {}, harnessName: 'codex', modelProvider: 'openai' };
  await assert.rejects(withRunTelemetry(runTelemetry({ otlp }), { runtime: 'private', configuration: compiled.configuration },
    () => assert.fail('the run must not start')), /needs a run history/);
  assert.equal(recordedRuns().length, 0);
});

test("an application's recorder that fails changes neither the worker, its commands nor its cleanup", async () => {
  let closed = 0;
  const open = async () => ({ completion: Promise.resolve({ exitCode: 0 }) }) as unknown as Awaited<ReturnType<NonNullable<Worker['open']>>>;
  const target = createExecutionTarget(compileConfiguration(fixture()), { executionTarget: { ...localTarget({ open }), close: async () => { closed++; } } });
  const worker = await target.provision(workerResources(compileConfiguration(fixture())), { deadlineMs: Date.now() + 5_000, signal,
    record: { record: () => { throw Error('disk full'); } } });
  await worker.isolate();
  assert.equal(await worker.run(agentCommand), 'done');
  await (await worker.open!({ command: 'node', args: [], timeoutMs: 1000, maxInputBytes: 1000, maxOutputBytes: 1000 })).completion;
  await target.close();
  assert.equal(closed, 1);
});

test('a gateway whose tool session was admitted in a run that is over records in the run of its worker', async () => {
  const session = await withRunTelemetry({}, { runtime: 'admission-only' }, () => admittedSession());
  const compiled = compileConfiguration(fixture());
  const target = createExecutionTarget(compiled, { executionTarget: localTarget() });
  const worker = await target.provision(workerResources(compiled));
  const isolation = await worker.isolate();
  const gateway = await openWorkerGateway({ address: isolation.address, grants: [], tools: session, model, signal });
  await isolation.connect(gateway.port);
  assert.deepEqual([await read(gateway, 'welcome.txt'), await read(gateway, 'private-notes.txt')], [200, 403]);
  await gateway.close();
  await target.close();
  const record = recordedRuns().find(({ run }) => run.runtime === 'sample-agent')!;
  assert.ok(typesOf(record).includes('tools.admitted'));
  assert.deepEqual(record.events.filter(event => event.type === 'tool.completed').map(event => event.data.verdict), ['allowed', 'refused']);
});

test('gateways that share a model session count its usage once', async () => {
  await withRunTelemetry({}, { runtime: 'shared-model' }, async () => {
    for (const subject of ['planner', 'coder']) {
      const gateway = await openWorkerGateway({ address: '127.0.0.1', grants: [], tools: await admittedSession(subject), model, signal });
      await gateway.close();
    }
  });
  const usage = recordedRuns()[0]!.events.find(event => event.type === 'model.usage')!.data;
  assert.deepEqual([usage.generationRequests, usage.reservedMicrousd], [2, 40]);
});

test('a request with an unreadable address, or a model request a rule denies, is recorded as well as refused', async () => {
  await withRunTelemetry({}, { runtime: 'refused-requests' }, async () => {
    const gateway = await openWorkerGateway({ address: '127.0.0.1', grants: [], tools: await admittedSession(), model, signal,
      deniedRequests: [{ method: 'POST', path: '/v1/responses' }] });
    const headers = { authorization: `Bearer ${gateway.token}` };
    assert.equal((await fetch(`${gateway.endpoint}/tools/read%2Ffile`, { headers })).status, 502);
    assert.equal((await fetch(`${gateway.endpoint}/v1/responses`, { method: 'POST', headers, body: '{}' })).status, 403);
    await gateway.close();
  });
  assert.deepEqual(recordedRuns()[0]!.events.filter(event => event.type === 'tool.completed').map(event => [event.data.request, event.data.verdict]),
    [['unreadable', 'failed'], ['POST /v1/responses', 'refused']]);
});

test('a gateway opened by work that outlives its run is recorded in a run of its own', async () => {
  let outlive = () => {};
  const over = new Promise<void>(resolve => { outlive = resolve; });
  let late: Promise<number[]> | undefined;
  await withRunTelemetry({}, { runtime: 'short-lived' }, async () => {
    late = over.then(async () => {
      const gateway = await openWorkerGateway({ address: '127.0.0.1', grants: [], tools: await admittedSession('latecomer'), model, signal });
      const statuses = [await read(gateway, 'welcome.txt'), await read(gateway, 'private-notes.txt')];
      await gateway.close();
      return statuses;
    });
  });
  outlive();
  assert.deepEqual(await late, [200, 403]);
  const record = recordedRuns().find(({ run }) => run.runtime === 'latecomer')!;
  assert.deepEqual(record.events.filter(event => event.type === 'tool.completed').map(event => event.data.verdict), ['allowed', 'refused']);
  assert.ok(typesOf(record).includes('tools.admitted'));
});

test('a gateway that serves one worker after another records each in its own run', async () => {
  const gateway = await openWorkerGateway({ address: '127.0.0.1', grants: [], tools: await admittedSession(), model, signal });
  for (const path of ['welcome.txt', 'private-notes.txt']) {
    const compiled = compileConfiguration(fixture());
    const target = createExecutionTarget(compiled, { executionTarget: localTarget() });
    const isolation = await (await target.provision(workerResources(compiled))).isolate();
    await isolation.connect(gateway.port);
    await read(gateway, path);
    await target.close();
  }
  await gateway.close();
  assert.deepEqual(recordedRuns().map(record => record.events.filter(event => event.type === 'tool.completed').map(event => event.data.verdict)).sort(),
    [['allowed'], ['refused']]);
});

test('a gateway left out of the record does not take its session off it', async () => {
  const session = await admittedSession('shared');
  for (const record of [false, undefined] as const) {
    const gateway = await openWorkerGateway({ address: '127.0.0.1', grants: [], tools: session, model, signal, ...(record === false ? { record } : {}) });
    await read(gateway, 'welcome.txt');
    await gateway.close();
  }
  const [record, ...others] = recordedRuns();
  assert.deepEqual([others.length, typesOf(record!).filter(type => type.startsWith('tool'))], [0, ['tools.admitted', 'tool.started', 'tool.completed']]);
});

test('a run that names only part of its harness or worker is still in the history', async () => {
  const partial = { runtime: 'plain-javascript', harness: { name: 'my-agent' }, worker: { image: 'busybox' } };
  await withRunTelemetry({}, partial as unknown as Parameters<typeof withRunTelemetry>[1], async () => {});
  assert.deepEqual(recordedRuns().map(({ run }) => [run.runtime, run.harness]), [['plain-javascript', { name: 'my-agent' }]]);
});
