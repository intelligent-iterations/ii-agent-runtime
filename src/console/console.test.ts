import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { validAuthorityGraph } from '../permissions/authority-graph.js';
import { beginRunJournal, type RunJournalEvent } from '../telemetry/run-journal.js';
import { startConsole } from './console-server.js';
import { categorize, interpretRun, runTimeline } from './run-events.js';
import { createConsoleWorkspaceFixture } from '../../test/console-workspace-fixture.js';
import { createWorkspaceIndex } from './workspace-index.js';
import { preflightSummary } from './workspace-model.js';
import { readFoundRun, scanWorkspace } from './workspace-sources.js';

function snapshotOf(historyDirectories: string[], configurationPaths: string[] = []) {
  return createWorkspaceIndex({ historyDirectories, configurationPaths }).current().snapshot;
}

function journalIn(directory: string, runtime: string) {
  const journal = beginRunJournal({ directory, configuration: { runtime }, metadata: { runtime } });
  assert.ok(journal);
  return journal;
}

test('a journal from any SDK caller appears as a runtime with its runs, without run-context events', t => {
  const directory = mkdtempSync(join(tmpdir(), 'console-generic-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const journal = beginRunJournal({
    directory, configuration: { anything: true },
    metadata: { runtime: 'my-own-agent', harness: { version: '1.2.3', model: 'house-model' }, worker: { image: 'busybox', cpu: 1, memoryMiB: 512, timeoutSeconds: 60 } },
  });
  assert.ok(journal);
  journal.record('my-app', 'step.started', { id: 'a' });
  journal.record('my-app', 'custom.thing', { note: 'kept' });
  journal.record('my-app', 'step.completed', { id: 'a' });
  journal.finish('succeeded');

  const snapshot = snapshotOf([directory]);
  assert.deepEqual(snapshot.runtimes.map(runtime => runtime.id), ['my-own-agent']);
  assert.equal(snapshot.runs[0]!.status, 'succeeded');
  assert.deepEqual(snapshot.tools, []);
  assert.deepEqual(snapshot.grants, []);
  assert.equal(snapshot.runs[0]!.preflight, undefined);

  const record = readFoundRun({ directory, runId: journal.runId })!;
  const timeline = runTimeline(record);
  assert.equal(timeline.events.length, 3);
  assert.deepEqual(timeline.spans.map(span => [span.label, span.outcome]), [['step', 'ok']]);
  assert.equal(categorize({ type: 'custom.thing' }), 'other');
  assert.equal(interpretRun(record).admission, 'unknown', 'nothing in this journal shows admission');
});

test('the workspace models revisions, permissions, credentials and environments from SDK records', t => {
  const fixture = createConsoleWorkspaceFixture(Date.parse('2026-12-06T12:00:00Z'));
  t.after(() => fixture.remove());
  const snapshot = snapshotOf([fixture.historyDirectory], [fixture.configurationDirectory]);

  assert.deepEqual(snapshot.runtimes.map(runtime => runtime.id).sort(), ['deploy-checker', 'log-triage', 'release-notes', 'video-render']);
  const releaseNotes = snapshot.runtimes.find(runtime => runtime.id === 'release-notes')!;
  assert.equal(releaseNotes.revisions.length, 2);
  assert.ok(releaseNotes.definition, 'the definition file is compiled with the SDK');
  assert.equal(snapshot.runtimes.find(runtime => runtime.id === 'deploy-checker')!.definition, undefined);

  // Revision 1 granted a workflow file: its runs carry a high finding; revision 2 narrowed the grant.
  const first = snapshot.runs.find(run => run.runtime === 'release-notes' && run.revision === 1)!;
  assert.ok(first.preflight && first.preflight.findings > 0);
  const writes = snapshot.grants.filter(grant => grant.tool === 'writeRepository' && grant.runtimes.includes('release-notes'))
    .sort((left, right) => right.lastSeenAt.localeCompare(left.lastSeenAt));
  assert.deepEqual(writes.map(grant => grant.resources.path), [['CHANGELOG.md'], ['CHANGELOG.md', '.github/workflows/release.yml']]);

  // The fixture shows what the runtime itself records: the escalation as a graph, a host's steps and the run's limits.
  const interpreted = (id: string) => {
    const found = scanWorkspace({ historyDirectories: [fixture.historyDirectory], configurationPaths: [] }).runs.find(run => run.runId === id)!;
    const record = readFoundRun(found)!;
    return { record, insight: interpretRun(record) };
  };
  const graph = interpreted(first.id).insight.preflight!.checks.find(check => check.id === 'github.workflow-execution')!.graph!;
  assert.ok(validAuthorityGraph(graph) && graph.edges.some(edge => edge.escalates));
  const hosted = interpreted(snapshot.runs.find(run => run.runtime === 'log-triage' && run.status === 'succeeded')!.id);
  assert.deepEqual(hosted.insight.deployment.map(step => `${step.stage} ${step.state}`),
    ['validated done', 'compiled done', 'plan done', 'host done', 'worker done', 'isolated done', 'teardown done']);
  assert.equal(hosted.record.run.limits!.maxModelRequests, 24);

  const deployChecker = snapshot.runs.find(run => run.runtime === 'deploy-checker' && run.preflight)!;
  assert.equal(deployChecker.preflight!.coverage, 'partial');
  // Each runtime carries its newest report, so an unknown check can be explained and linked without another request.
  const latest = snapshot.runtimes.find(runtime => runtime.id === 'deploy-checker')!.latestPreflight!;
  assert.equal(latest.report.checks.find(check => check.status === 'unknown')?.id, 'aws.lambda-code-role');
  assert.equal(latest.admissionChecks?.required?.includes('aws.lambda-code-role'), false, 'admission recorded that the unknown check was advisory');
  assert.equal(snapshot.runtimes.find(runtime => runtime.id === 'release-notes')!.latestPreflight!.runId, snapshot.runs.find(run => run.runtime === 'release-notes' && run.preflight)!.id);
  assert.equal(snapshot.runs.filter(run => run.runtime === 'release-notes' && run.status === 'denied').length > 0, true);

  assert.ok(snapshot.credentials.length > 0);
  for (const credential of snapshot.credentials) assert.deepEqual(Object.keys(credential).filter(key => /value|secret/i.test(key)), []);
  assert.equal(snapshot.environments.length, 4);
  assert.ok(snapshot.environments.every(environment => /@sha256:[a-f0-9]{64}$/.test(environment.image)));
});

test('history locations are searched at any depth, without following links or entering hidden folders', t => {
  const root = mkdtempSync(join(tmpdir(), 'console-walk-'));
  const elsewhere = mkdtempSync(join(tmpdir(), 'console-elsewhere-'));
  t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(elsewhere, { recursive: true, force: true }); });
  journalIn(join(root, 'team', 'project-a'), 'shallow').finish('succeeded');
  journalIn(join(root, 'a', 'b', 'c', 'd', 'project-b'), 'deep').finish('succeeded');
  journalIn(join(root, 'node_modules', 'some-package'), 'in-node-modules').finish('succeeded');
  journalIn(join(root, '.cache', 'project-c'), 'hidden').finish('succeeded');
  journalIn(join(elsewhere, 'project-d'), 'linked').finish('succeeded');
  symlinkSync(elsewhere, join(root, 'linked'));
  mkdirSync(join(root, 'team', 'project-a', '1796000000000-00000000-0000-0000-0000-000000000001'));

  const scan = scanWorkspace({ historyDirectories: [root], configurationPaths: [] });
  assert.deepEqual(scan.runs.map(run => run.directory.slice(root.length)).sort(), ['/a/b/c/d/project-b', '/team/project-a']);
  assert.equal(scan.sources.filter(source => source.status === 'ok').length, 2, 'a run folder without run.json yet is not a run');
  assert.deepEqual(snapshotOf([root]).runtimes.map(runtime => runtime.id).sort(), ['deep', 'shallow']);

  const deeper = join(root, 'a', 'b', 'c', 'd', 'e', 'f', 'g');
  journalIn(deeper, 'too-deep').finish('succeeded');
  const bounded = scanWorkspace({ historyDirectories: [root], configurationPaths: [] });
  assert.ok(!bounded.runs.some(run => run.directory === deeper), 'the walk stops at its depth limit');
  assert.ok(bounded.sources.some(source => source.location === root && source.status === 'partial'), 'and says it stopped');
});

test('the index reads a run again only when its files change, and versions the workspace', t => {
  const directory = mkdtempSync(join(tmpdir(), 'console-index-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const finished = journalIn(directory, 'finished');
  finished.finish('succeeded');
  const open = journalIn(directory, 'open');
  let clock = new Date(2026, 11, 15, 10).getTime();
  const index = createWorkspaceIndex({ historyDirectories: [directory], configurationPaths: [] }, { minRefreshMs: 0, now: () => new Date(clock) });

  const first = index.current();
  assert.equal(first.snapshot.runs.length, 2);
  assert.equal(index.current(), first, 'an unchanged workspace is not rebuilt');

  open.record('gateway', 'tool.started', { callId: 'c1', tool: 'readFile', path: 'secrets.txt' });
  open.record('gateway', 'tool.completed', { callId: 'c1', verdict: 'refused' });
  const grown = index.current();
  assert.notEqual(grown.version, first.version, 'a growing event log is a new version');
  assert.equal(grown.snapshot.runs.find(run => run.runtime === 'open')!.decisions.refused, 1);

  open.finish('failed');
  const done = index.current();
  assert.notEqual(done.version, grown.version, 'finishing replaces run.json, which is a new version');
  assert.equal(done.snapshot.runs.find(run => run.runtime === 'open')!.status, 'failed');

  clock += 24 * 60 * 60 * 1000;
  assert.notEqual(index.current().version, done.version, 'a new day is a new version, since daily counts move');

  chmodSync(join(directory, open.runId, 'events.jsonl'), 0o644);
  const refused = index.current();
  assert.deepEqual(refused.snapshot.runs.map(run => run.runtime), ['finished'], 'a run the SDK refuses to read is not shown');
  assert.match(refused.snapshot.sources[0]!.detail ?? '', /1 run could not be read/);

  rmSync(join(directory, finished.runId), { recursive: true });
  assert.equal(index.current().snapshot.runs.length, 0, 'a removed run leaves the index');

  const throttled = createWorkspaceIndex({ historyDirectories: [directory], configurationPaths: [] }, { minRefreshMs: 60_000, now: () => new Date(clock) });
  const before = throttled.current();
  journalIn(directory, 'later').finish('succeeded');
  assert.equal(throttled.current(), before, 'refreshes closer together than minRefreshMs reuse the last walk');
  clock += 60_000;
  assert.equal(throttled.current().snapshot.runs.length, 1);
});

test('the run interpreter pairs tool calls and keeps unknown events', () => {
  const at = (offset: number) => new Date(Date.parse('2026-12-06T12:00:00Z') + offset).toISOString();
  const record = {
    run: { schemaVersion: 1, runId: '1796000000000-00000000-0000-0000-0000-000000000000', runtime: 'x', status: 'succeeded', startedAt: at(0), finishedAt: at(900),
      harness: { version: '1.0.0', model: 'm' }, worker: { image: 'i', cpu: 1, memoryMiB: 256, timeoutSeconds: 60 }, configurationDigest: 'sha256:0' },
    events: [
      { type: 'tool.started', source: 'gateway', timestamp: at(100), data: { callId: 'c1', tool: 'readThing', path: 'a' } },
      { type: 'tool.completed', source: 'gateway', timestamp: at(150), data: { callId: 'c1', tool: 'readThing', verdict: 'refused', status: 403, durationMs: 50 } },
      { type: 'model.usage', source: 'gateway', timestamp: at(800), data: { generationRequests: 2, usage: { inputTokens: 10, outputTokens: 5 } } },
      { type: 'vendor.custom', source: 'other', timestamp: at(850), data: {} },
    ],
  } as never;
  const insight = interpretRun(record);
  assert.deepEqual(insight.toolCalls.map(call => [call.tool, call.verdict, call.durationMs]), [['readThing', 'refused', 50]]);
  assert.equal(insight.usage.inputTokens, 10);
  assert.equal(insight.admission, 'admitted', 'a tool call reaches the gateway only after admission');
  assert.equal(runTimeline(record).events.length, 4);

  // A refusal recorded by admitToolSession names its checks and keeps the access the run asked for.
  const refused = interpretRun({ ...(record as { run: object }), run: { ...(record as { run: object }).run, status: 'failed' }, events: [
    { type: 'admission.denied', source: 'runtime', timestamp: at(10), data: { subject: 's', tools: [], grants: [], credentials: [], reason: 'PREFLIGHT_REQUIREMENT_UNMET', failedChecks: ['files.coverage'] } },
  ] } as never);
  assert.deepEqual([refused.admission, refused.admissionChecks?.failed, refused.toolSession?.subject], ['refused', ['files.coverage'], 's']);
});

function recordedRun(events: [second: number, type: string, data?: Record<string, unknown>][], status: 'started' | 'succeeded' | 'failed' = 'succeeded') {
  const at = (second: number) => new Date(Date.UTC(2026, 11, 15, 12, 0, second)).toISOString();
  return { run: { schemaVersion: 1 as const, runId: '1797336000000-11111111-1111-4111-8111-111111111111', runtime: 'release-notes', status, startedAt: at(0), configurationDigest: 'sha256:x' },
    events: events.map(([second, type, data = {}]): RunJournalEvent => ({ timestamp: at(second), source: 'runtime', type, data })) };
}

test('deployment steps follow the recorded stages, and a stage that never ended is not shown as done', () => {
  const stages: Parameters<typeof recordedRun>[0] = [[1, 'deployment.target', { hosting: 'aws' }], [2, 'deployment.validated', { configurationDigest: 'sha256:a' }],
    [3, 'deployment.plan.started'], [7, 'deployment.plan.completed', { planDigest: 'abc', durationMs: 4_000 }], [8, 'deployment.host.started', { provider: 'aws' }]];
  const steps = interpretRun(recordedRun(stages, 'started')).deployment;
  assert.deepEqual(steps, [{ stage: 'validated', state: 'done', startMs: 2_000, details: { configurationDigest: 'sha256:a' } },
    { stage: 'plan', state: 'done', startMs: 3_000, durationMs: 4_000, details: { planDigest: 'abc' } }, { stage: 'host', state: 'active', startMs: 8_000, details: { provider: 'aws' } }]);
  assert.equal(interpretRun(recordedRun(stages, 'failed')).deployment.at(-1)!.state, 'interrupted', 'the run is over');
  const twoWorkers = interpretRun(recordedRun([[1, 'deployment.worker.started'], [2, 'deployment.worker.completed'], [3, 'deployment.worker.started'], [5, 'deployment.worker.failed']])).deployment;
  assert.deepEqual(twoWorkers.map(step => [step.state, step.durationMs]), [['done', 1_000], ['failed', 2_000]]);
});

test('a graph from a journal is passed on only when it holds together', () => {
  const graph = { nodes: [{ id: 'agent', kind: 'agent', name: 'agent' }, { id: 'grant', kind: 'grant', name: 'contents.write' }], edges: [{ from: 'agent', to: 'grant', escalates: false }] };
  const check = (id: string, value: unknown) => ({ id, provider: 'github', status: 'clear', severity: 'info', summary: '', tools: [], path: [], evidence: [], limitations: [], graph: value });
  const report = { configurationDigest: 'sha256:a', evaluatedAt: 0, expiresAt: 1, coverage: 'partial', exhaustive: false,
    checks: [check('kept', graph), check('loose-edge', { ...graph, edges: [{ from: 'agent', to: 'gone', escalates: true }] }), check('not-a-graph', 'x')] };
  const checks = interpretRun(recordedRun([[1, 'preflight.completed', report]])).preflight!.checks;
  assert.deepEqual(checks.map(item => [item.id, Boolean(item.graph)]), [['kept', true], ['loose-edge', false], ['not-a-graph', false]]);
});

test('a provider preflighted without an inspector is counted as not checked, apart from undecided checks', () => {
  const check = (id: string, summary: string) => ({ id, provider: 'files', status: 'unknown', severity: 'warning', summary, tools: [], path: [], evidence: [], limitations: [] });
  const report = (...checks: object[]) => ({ configurationDigest: 'sha256:0', evaluatedAt: 0, expiresAt: 0, coverage: 'partial', exhaustive: false, checks }) as never;
  assert.deepEqual([preflightSummary(report(check('files.coverage', 'No inspector configured for this provider'))).uninspected,
    preflightSummary(report(check('files.coverage', 'Required evidence is missing, stale, or invalid'))).uninspected], [1, 0]);
});

function send(url: string, { method = 'GET', headers = {}, body }: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
  const target = new URL(url);
  return new Promise<{ status: number; body: string; headers: Record<string, unknown> }>((resolvePromise, reject) => {
    const length = body === undefined ? {} : { 'content-length': String(Buffer.byteLength(body)) };
    const outgoing = httpRequest({ host: target.hostname, port: target.port, path: target.pathname, method, headers: { host: target.host, ...length, ...headers } }, response => {
      let text = '';
      response.setEncoding('utf8').on('data', chunk => { text += chunk; }).on('end', () => resolvePromise({ status: response.statusCode ?? 0, body: text, headers: response.headers }));
    });
    outgoing.on('error', reject);
    outgoing.end(body);
  });
}

test('the console server answers only its own origin and is read-only', async t => {
  const fixture = createConsoleWorkspaceFixture();
  const running = await startConsole({ locations: { historyDirectories: [fixture.historyDirectory], configurationPaths: [fixture.configurationDirectory] } });
  t.after(async () => { await running.close(); fixture.remove(); });
  const origin = running.url.replace(/\/$/, '');

  assert.equal((await send(`${origin}/api/workspace`, { headers: { host: 'evil.example' } })).status, 403);
  const page = await send(`${origin}/`);
  assert.equal(page.status, 200);
  assert.match(String(page.headers['content-security-policy']), /default-src 'self'/);
  assert.equal((await send(`${origin}/../package.json`)).status === 200 && (await send(`${origin}/../package.json`)).body.includes('"name"'), false);

  const workspace = JSON.parse((await send(`${origin}/api/workspace`)).body);
  assert.equal(workspace.runtimes.length, 4);
  const run = JSON.parse((await send(`${origin}/api/runs/${workspace.runs[0].id}`)).body);
  assert.ok(run.events.length > 0);

  const listed = await send(`${origin}/api/workspace`);
  const etag = String(listed.headers.etag);
  assert.match(etag, /^"[0-9a-f]{32}"$/);
  const unchanged = await send(`${origin}/api/workspace`, { headers: { 'if-none-match': etag } });
  assert.deepEqual([unchanged.status, unchanged.body], [304, ''], 'an unchanged workspace is answered without a body');
  assert.equal((await send(`${origin}/api/workspace`, { headers: { 'if-none-match': '"stale"' } })).status, 200);

  const configuration = readFileSync(join(fixture.configurationDirectory, 'log-triage.runtime.json'), 'utf8').replace('"id": "log-triage"', '"id": "log-triage-copy"');
  const headers = { origin, 'content-type': 'application/json' };
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    for (const path of ['/api/drafts/validate', '/api/drafts/save', '/api/workspace', '/']) {
      const refused = await send(`${origin}${path}`, { method, headers, body: configuration });
      assert.equal(refused.status, 405, `${method} ${path}`);
      assert.equal(refused.headers.allow, 'GET');
    }
  }
  for (const path of ['/api/session', '/api/schema/runtime-configuration', '/api/drafts/save']) assert.equal((await send(`${origin}${path}`)).status, 404, path);
  assert.deepEqual(readdirSync(fixture.configurationDirectory).filter(name => name.includes('log-triage-copy')), [], 'the console writes no definitions');
});

test('the CLI lists the console command and rejects an invalid port before starting anything', async () => {
  const { spawnSync } = await import('node:child_process');
  const cli = (...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', 'src/deployment/cli.ts', ...args], { encoding: 'utf8', timeout: 30_000 });
  assert.match(cli('--help').stdout, /console +Open a local dashboard/);
  assert.match(cli('console', '--help').stdout, /console \[--history <directory>\]\.\.\. \[--config <path>\]/);
  assert.doesNotMatch(cli('console', '--help').stdout, /--definitions/);
  assert.equal(cli('console', '--definitions', '.').status, 2, 'the console takes no directory to write to');
  assert.equal(cli('console', '--sample').status, 2, 'the console shows recorded runs only');
  for (const port of ['70000', 'abc', '0']) {
    const invalid = cli('console', '--port', port);
    assert.equal(invalid.status, 2, `--port ${port}`);
    assert.match(invalid.stderr, /--port must be a whole number/);
  }
});

/** The value, and the value with each part of it replaced by something else, one at a time. */
function* damaged(value: unknown): Generator<unknown> {
  for (const replacement of [null, 7, 'text', [null], {}, undefined]) yield replacement;
  if (!value || typeof value !== 'object') return;
  for (const [key, part] of Object.entries(value)) for (const changed of damaged(part))
    yield Array.isArray(value) ? value.map((item, index) => index === Number(key) ? changed : item) : { ...value, [key]: changed };
}

test('one damaged journal never hides the other runs', t => {
  const directory = mkdtempSync(join(tmpdir(), 'console-damaged-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const healthy = journalIn(directory, 'healthy');
  healthy.finish('succeeded');
  const journal = beginRunJournal({ directory, configuration: {}, metadata: { runtime: 'damaged', harness: { name: 'codex', version: '1', model: 'm' },
    worker: { image: 'busybox', cpu: 1, memoryMiB: 512, timeoutSeconds: 60 }, limits: { maxModelRequests: 3 } } })!;
  const grant = { subject: 'reader', tool: 'read', resources: { path: ['a.txt'] }, arguments: {} };
  const session = { subject: 'reader', grants: [grant, { ...grant, subject: 'writer' }], requiredChecks: ['github.workflow'],
    tools: [{ name: 'read', provider: 'github', operation: 'files.read', description: 'Read.', resourceFields: ['path'], inputSchema: {} }],
    credentials: [{ provider: 'github', resource: 'r', key: 'k', assignment: 'a' }] };
  const check = { id: 'github.workflow', provider: 'github', status: 'clear', severity: 'info', summary: 'Clear.', tools: ['read'], path: ['reader'], limitations: ['None.'],
    evidence: [{ source: 'github', resource: 'r', observedAt: 1 }], graph: { nodes: [{ id: 'a', kind: 'agent', name: 'reader' }], edges: [] } };
  journal.record('runtime', 'preflight.completed', { configurationDigest: 'sha256:x', evaluatedAt: 1, expiresAt: 2, coverage: 'supported-checks-complete', checks: [check] });
  journal.record('runtime', 'tools.admitted', session);
  journal.record('runtime', 'deployment.target', { hosting: 'local', isolation: 'docker' });
  journal.record('gateway', 'tool.started', { callId: 'c', tool: 'read', path: 'a.txt' });
  journal.record('gateway', 'model.usage', { generationRequests: 1, usage: { inputTokens: 1 } });
  journal.finish('succeeded');
  const files = { 'run.json': join(directory, journal.runId, 'run.json'), 'events.jsonl': join(directory, journal.runId, 'events.jsonl') };
  const summary = readFileSync(files['run.json'], 'utf8');
  const events = readFileSync(files['events.jsonl'], 'utf8').trim().split('\n');
  let variants = 0;
  const shows = (what: string) => {
    variants++;
    let runs: string[] = [];
    assert.doesNotThrow(() => { runs = snapshotOf([directory]).runs.map(run => run.runtime); }, what);
    assert.ok(runs.includes('healthy'), what);
  };
  assert.deepEqual(snapshotOf([directory]).runs.map(run => run.runtime).sort(), ['damaged', 'healthy']);
  for (const variant of damaged(JSON.parse(summary))) { writeFileSync(files['run.json'], JSON.stringify(variant) ?? ''); shows(`summary ${JSON.stringify(variant)}`); }
  writeFileSync(files['run.json'], summary);
  for (const [index, line] of events.entries()) for (const variant of damaged(JSON.parse(line))) {
    writeFileSync(files['events.jsonl'], events.map((other, at) => at === index ? JSON.stringify(variant) ?? '' : other).join('\n'));
    shows(`event ${JSON.stringify(variant)}`);
  }
  assert.ok(variants > 300);
});

test('text from the server is shown as text, even when it is an object that names markup', async t => {
  class TestNode { children: TestNode[] = []; innerHTML = ''; constructor(readonly text = '') {} append(child: TestNode) { this.children.push(child); } }
  Object.assign(globalThis, { Node: TestNode, document: { createElement: () => new TestNode(), createTextNode: (text: string) => new TestNode(text) } });
  t.after(() => { for (const name of ['Node', 'document']) Reflect.deleteProperty(globalThis, name); });
  const { h, parseReceived } = await import(new URL('../../console/ui.js', import.meta.url).href);
  const fromJournal = parseReceived('{"path":{"innerHTML":["<b>markup</b>"]}}').path;
  for (const node of [h('span', fromJournal), h('span', {}, fromJournal)]) {
    assert.deepEqual([node.innerHTML, node.children.map((child: TestNode) => child.text)], ['', ['{"innerHTML":["<b>markup</b>"]}']]);
  }
  assert.doesNotThrow(() => parseReceived('['.repeat(5_000) + ']'.repeat(5_000)), 'a deep answer is read without running out of stack');
});

test('a run shows what it recorded when its harness, worker or a check is incomplete', t => {
  const directory = mkdtempSync(join(tmpdir(), 'console-partial-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const harnesses = [{ name: 'my-agent' }, { name: 'my-agent', version: 2, model: 'm' }, { version: '1', model: 'm' }];
  for (const harness of harnesses) {
    const journal = beginRunJournal({ directory, configuration: {}, metadata: { runtime: 'partial', worker: { image: 'busybox' }, harness } as unknown as Parameters<typeof beginRunJournal>[0]['metadata'] })!;
    const check = { id: 'custom.scope', status: 'not-applicable', severity: 'info', summary: 'Not used.', tools: [], path: [], limitations: [], evidence: [{ source: 'inventory' }] };
    journal.record('runtime', 'preflight.completed', { configurationDigest: 'sha256:x', evaluatedAt: 1, expiresAt: 2, coverage: 'supported-checks-complete', checks: [check] });
    journal.finish('succeeded');
  }
  const { runs, runtimes, sources } = snapshotOf([directory]);
  assert.deepEqual(sources.map(source => [source.status, source.runs]), [['ok', 3]]);
  assert.equal(runtimes[0]!.latestPreflight!.report.checks[0]!.provider, 'custom');
  assert.deepEqual(runs.map(run => [run.harness?.name, run.harness?.version, run.harness?.model, run.worker, run.preflight?.notApplicable]).sort(),
    [[undefined, '1', 'm', undefined, 1], ['my-agent', '', 'model not recorded', undefined, 1], ['my-agent', '2', 'm', undefined, 1]].sort());
});

test('a journal nested too deep to walk is unreadable, and the other runs still show', t => {
  const directory = mkdtempSync(join(tmpdir(), 'console-deep-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  journalIn(directory, 'healthy').finish('succeeded');
  const deep = journalIn(directory, 'deep');
  deep.finish('succeeded');
  const nested = '{"a":'.repeat(20_000) + '1' + '}'.repeat(20_000);
  writeFileSync(join(directory, deep.runId, 'events.jsonl'), `{"timestamp":"2026-12-15T12:00:00Z","source":"app","type":"x","data":{"deep":${nested}}}\n`, { mode: 0o600 });
  const { runs, sources } = snapshotOf([directory]);
  assert.deepEqual([runs.map(run => run.runtime), sources[0]!.status, sources[0]!.runs], [['healthy'], 'partial', 1]);
});
