import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { launchFromHub, type HubLaunchAdapters } from '../src/hub/hub-launch.js';
import { hubPolicy } from '../src/hub/hub-policy.js';
import { samplePolicy } from './policy-fixture.js';
import { digest } from '@intelligent-iterations/ii-agent-runtime/runtime';
import { executionServices } from '@intelligent-iterations/ii-agent-runtime/pipeline';
import { listRunHistory, readRunHistory, type RunJournalRecord } from '@intelligent-iterations/ii-agent-runtime/telemetry';
import { GitHubError, type GitHubApi } from '../src/github/github-api.js';
import type { HubLayoutName } from '../src/hub/hub-layout.js';

const policy = hubPolicy(samplePolicy());
// Each layout's durable names, written out: a hub made under the earlier name must keep every one of them.
const layouts = {
  current: { hub: 'example/software-factory', folder: '.software-factory', kind: 'software-factory-hub', prefix: 'software-factory', email: 'software-factory@users.noreply.github.com' },
  legacy: { hub: 'example/agent-factory', folder: '.agent-factory', kind: 'agent-factory-hub', prefix: 'agent-factory', email: 'agent-factory@users.noreply.github.com' },
};
const faults = ['none', 'no-push', 'no-pr-permission', 'missing-base', 'no-target', 'other-label', 'not-installed', 'authorization', 'admission', 'provision', 'second-authorization', 'execution', 'revocation'];

test('hub launch replies on the issue, verifies with a read-only token, reserves, runs and cleans up at every outcome, in either layout', async testContext => {
  // Every outcome in the current layout; a hub made under the earlier name launches with all of its own durable names.
  const cases: Array<[string, HubLayoutName]> = [...faults.map(fault => [fault, 'current'] as [string, HubLayoutName]), ['none', 'legacy'], ['admission', 'legacy']];
  for (const [fault, layoutName] of cases) {
    await checkHubLaunchCase(testContext, { fault, layoutName });
  }
});

test('a hub with an OpenTelemetry collector sends each task run there, and no collector setting stays in the environment', async testContext => {
  const collector = await localCollector(testContext);
  const { env: workflowEnvironment, body } = launchEnvironment(testContext, { fault: 'none', layoutName: 'current' });
  // As the workflow passes them: an unset variable arrives empty.
  Object.assign(workflowEnvironment, { OTEL_EXPORTER_OTLP_ENDPOINT: collector.endpoint,
    OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Bearer%20synthetic-collector-key', OTEL_EXPORTER_OTLP_TIMEOUT: '' });
  await runLaunchCase(workflowEnvironment, { names: layouts.current, fault: 'none', body, calls: [], comments: [], pulls: [] });

  assert.deepEqual(Object.keys(workflowEnvironment).filter(name => name.startsWith('OTEL_')), [], 'taken out before the run starts anything');
  assert.deepEqual(collector.received.map(request => request.path).sort(), ['/otel/v1/logs', '/otel/v1/metrics', '/otel/v1/traces']);
  assert.ok(collector.received.every(request => request.authorization === 'Bearer synthetic-collector-key'));
  const sent = JSON.stringify(collector.received.map(request => request.body));
  assert.doesNotMatch(sent, /synthetic-(?:pem|model-key|installation-key|pull-key|actions-key|collector-key)|Add a README/, 'no credential or task text');
  const bodyOf = (path: string) => collector.received.find(request => request.path === path)!.body;
  const spans = bodyOf('/otel/v1/traces').resourceSpans[0].scopeSpans[0].spans.map((span: { name: string }) => span.name);
  assert.deepEqual(spans.sort(), ['agent', 'agent run', 'chat gpt-6-astra', 'deployment.teardown', 'deployment.worker', 'worker.setup']);
  const logs = bodyOf('/otel/v1/logs').resourceLogs[0].scopeLogs[0].logRecords.map((log: { eventName: string }) => log.eventName);
  for (const event of ['launch.launch.authorized', 'launch.budget.reserved', 'gateway.grant.issued', 'supervisor.worker.isolated',
    'delivery.pull-request.opened', 'supervisor.cleanup.completed']) assert.ok(logs.includes(event), event);
});

test('a hub that keeps run history adds the journal to its evidence, and a journal over the budget is left out', async testContext => {
  const launch = async (artifacts: Record<string, unknown>, journalBytes = 0) => {
    const { env: workflowEnvironment, root, body } = launchEnvironment(testContext, { fault: 'none', layoutName: 'current' });
    const hubFile = JSON.stringify({ ...JSON.parse(policy), artifacts });
    await runLaunchCase(workflowEnvironment, { names: layouts.current, fault: 'none', body, calls: [], comments: [], pulls: [], policy: hubFile, journalBytes });
    const evidence = readFileSync(join(root, 'output'), 'utf8').trim().slice('artifact_directory='.length);
    return { evidence, history: join(evidence, 'run-history'), local: workflowEnvironment.II_RUNTIME_HISTORY_DIR! };
  };
  const kept = await launch({ retentionDays: 7, maxBytes: 1048576, runHistory: true });
  const [run] = listRunHistory(kept.history).runs;
  assert.equal(run!.status, 'succeeded');
  assert.ok(readRunHistory(run!.runId, kept.history)!.events.some(event => event.type === 'pull-request.opened'));
  assert.deepEqual(listRunHistory(kept.local).runs, [], 'the journal is kept once');

  const bytes = (directory: string) => readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isFile())
    .reduce((sum, entry) => sum + statSync(join(directory, entry.name)).size, 0);
  const over = await launch({ retentionDays: 7, maxBytes: bytes(kept.evidence) + 32_768, runHistory: true }, 40_000);
  assert.equal(existsSync(over.history), false);
  assert.equal(JSON.parse(readFileSync(join(over.evidence, 'run.json'), 'utf8')).status, 'worker-completed', 'the run itself stands');

  const off = await launch({ retentionDays: 7, maxBytes: 1048576 });
  assert.equal(existsSync(off.history), false);
  assert.equal(listRunHistory(off.local).runs.length, 1);
});

/** A local OTLP/HTTP collector that keeps each request's path, authorization header and JSON body. */
async function localCollector(testContext: TestContext) {
  const received: Array<{ path: string; authorization: string | undefined; body: any }> = [];
  const server = createServer((request, response) => {
    let text = '';
    request.on('data', chunk => { text += chunk; });
    request.on('end', () => {
      received.push({ path: request.url ?? '', authorization: request.headers.authorization, body: JSON.parse(text) });
      response.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  testContext.after(() => new Promise(resolve => server.close(resolve)));
  return { received, endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}/otel` };
}

type LaunchCase = { fault: string; layoutName: HubLayoutName };
type LayoutNames = (typeof layouts)[HubLayoutName];
interface LaunchFixture {
  names: LayoutNames;
  fault: string;
  body: string;
  calls: string[];
  comments: string[];
  pulls: Array<Record<string, unknown>>;
  /** The hub's policy file, when the case changes it. */
  policy?: string;
  /** Bytes the run adds to its journal, to make it larger than the evidence budget. */
  journalBytes?: number;
}

async function checkHubLaunchCase(testContext: TestContext, { fault, layoutName }: LaunchCase): Promise<void> {
  const { env: workflowEnvironment, root, body } = launchEnvironment(testContext, { fault, layoutName });
  const fixture: LaunchFixture = { names: layouts[layoutName], fault, body, calls: [], comments: [], pulls: [] };
  const { calls, comments } = fixture;
  await runLaunchCase(workflowEnvironment, fixture);
  assert.equal(workflowEnvironment.FACTORY_APP_PRIVATE_KEY, undefined);
  if (fault === 'no-target') {
    assert.deepEqual(calls, []);
    assert.match(comments[0]!, /Name the repository to change/);
    assert.deepEqual(listRunHistory(workflowEnvironment.II_RUNTIME_HISTORY_DIR!).runs, [], 'no task run, no journal');
    return;
  }
  if (fault === 'other-label') {
    assert.deepEqual([calls, comments], [[], []], 'an unrelated label is ignored silently');
    assert.deepEqual(listRunHistory(workflowEnvironment.II_RUNTIME_HISTORY_DIR!).runs, [], 'no task run, no journal');
    return;
  }
  const report = readRunEvidence(root, workflowEnvironment.II_TELEMETRY_FILE!, fixture);
  assertLaunchOutcome(fixture, report);
  assertRunJournal(workflowEnvironment.II_RUNTIME_HISTORY_DIR!, fixture, report);
}

function launchEnvironment(testContext: TestContext, { fault, layoutName }: LaunchCase) {
  const names = layouts[layoutName];
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'factory-hub-launch-')));
  const owner = randomUUID();
  writeFileSync(join(root, '.owner'), owner, { flag: 'wx' });
  testContext.after(() => { assert.equal(readFileSync(join(root, '.owner'), 'utf8'), owner); rmSync(root, { recursive: true }); });
  writeFileSync(join(root, 'output'), '');
  const body = fault === 'no-target' ? 'Please fix sample-project' : '### Repository\n\nsample-project\n\n### Task\n\nAdd a README';
  writeFileSync(join(root, 'event.json'), JSON.stringify({ action: fault === 'other-label' ? 'labeled' : 'opened', label: { name: 'bug' },
    issue: { number: 3, body }, repository: { id: 5, full_name: names.hub } }));
  const workflowEnvironment: NodeJS.ProcessEnv = { GITHUB_ACTIONS: 'true', RUNNER_OS: 'Linux', RUNNER_ENVIRONMENT: 'github-hosted', GITHUB_EVENT_NAME: 'issues',
    II_TELEMETRY_FILE: join(root, 'runs.jsonl'), II_RUNTIME_HISTORY_DIR: join(root, 'history'),
    GITHUB_SERVER_URL: 'https://github.com', GITHUB_API_URL: 'https://api.github.com', GITHUB_REPOSITORY: names.hub.replace('example/', 'Example/'), FACTORY_HUB_LAYOUT: layoutName,
    GITHUB_WORKFLOW_SHA: 'a'.repeat(40), GITHUB_REPOSITORY_ID: '5', GITHUB_RUN_ID: '70', GITHUB_RUN_ATTEMPT: '1', GITHUB_EVENT_PATH: join(root, 'event.json'),
    FACTORY_GITHUB_TOKEN: 'synthetic-actions-key', FACTORY_APP_PRIVATE_KEY: 'synthetic-pem', FACTORY_CODEX_API_KEY: 'synthetic-model-key',
    RUNNER_TEMP: root, FACTORY_ARTIFACT_PARENT: join(root, 'software-factory-artifacts'), GITHUB_OUTPUT: join(root, 'output'), PATH: '/usr/bin:/bin' };
  return { env: workflowEnvironment, root, body };
}

function fixtureHubApi({ names, comments, policy: hubFile = policy }: LaunchFixture): GitHubApi {
  const manifest = { schemaVersion: 2, kind: names.kind, organization: 'example', hub: { repository: names.hub, id: 5, branch: 'main' }, app: { id: 100, installationId: 200 } };
  const file = (content: string) => ({ status: 200, requestId: null, body: { encoding: 'base64', content: Buffer.from(content).toString('base64') } });
  return { requests: 0, async request(method, path, requestBody) {
    if (method === 'POST' && path === `/repos/${names.hub}/issues/3/comments`) { comments.push(String((requestBody as any).body)); return { status: 201, requestId: null, body: {} }; }
    // The hub's files are read only from the folder of the layout its workflow names.
    if (path.startsWith(`/repos/${names.hub}/contents/${names.folder}/hub.json?`)) return file(JSON.stringify(manifest));
    if (path.startsWith(`/repos/${names.hub}/contents/${names.folder}/policy.json?`)) return file(hubFile);
    if (path === `/repos/${names.hub}/commits/main`) return { status: 200, requestId: null, body: { sha: 'b'.repeat(40) } };
    throw Error(`Unexpected hub request ${method} ${path}`);
  } };
}

function fixtureTargetApi(credential: () => string | Promise<string>, { fault, names, pulls }: LaunchFixture): GitHubApi {
  return { requests: 0, async request(method, path, requestBody) {
      // The run's own tokens check what reached GitHub after the agent finishes; only the hub's pull request token opens one.
      if (method === 'POST' && path === '/repos/example/sample-project/pulls') {
        assert.equal(credential(), 'synthetic-pull-key', 'the pull request is opened with the hub-only token');
        pulls.push(requestBody as Record<string, unknown>);
        return { status: 201, requestId: null, body: { number: 7, html_url: 'https://github.com/example/sample-project/pull/7' } };
      }
      assert.equal(method, 'GET');
      if (path === '/repos/example/sample-project/branches/dev') return { status: 404, requestId: null, body: {} };
      if (path === `/repos/example/sample-project/branches/${names.prefix}/issue-3-run-70`) return fault === 'no-push' ? { status: 404, requestId: null, body: {} } : { status: 200, requestId: null, body: {} };
      if (path === `/repos/example/sample-project/compare/main...${names.prefix}%2Fissue-3-run-70`) return { status: 200, requestId: null, body: { ahead_by: 2, files: [{}, {}, {}] } };
      throw Error(`Unexpected target request ${path}`);
  } };
}

function fixtureGitHub(fixture: LaunchFixture): NonNullable<HubLaunchAdapters['github']> {
  const { names, fault, calls } = fixture;
  const hubApi = fixtureHubApi(fixture);
  return {
    createGitHubApi: options => options.credential() === 'synthetic-actions-key' ? hubApi : fixtureTargetApi(options.credential, fixture),
    authorizeIssueTask: fixtureAuthorizer(fixture),
    githubOrderedAdmissionStore: (_api, identity, consumer) => {
      assert.equal(identity.repository, names.hub);
      assert.deepEqual(consumer, { name: names.prefix, displayName: 'Software Factory' }, 'the layout\'s admission ledger keeps its name');
      return { append: async () => 1, read: async () => [], settle: async () => {} }; },
    reserveInvocationOrdered: async ({ input, now }) => {
      calls.push('reserve');
      assert.equal(input.resource, names.hub, 'one organization-wide budget');
      return fault === 'admission' ? { allowed: false, reason: 'concurrency-limit' } : { allowed: true, reservationDigest: digest('reservation'),
        reservation: { ...input, schemaVersion: 1, createdAt: now, expiresAt: now + 60000, reservedMicrousd: 1000 } };
    },
    createInstallationIssuer: () => ({ issue: async (repository, permissions) => {
      if (fault === 'not-installed') throw new GitHubError('ISSUANCE', 422);
      calls.push(`mint:${repository}:${Object.entries(permissions).map(([name, level]) => `${name}=${level}`).join(',')}`);
      if (permissions.pull_requests) assert.deepEqual(permissions, { contents: 'read', pull_requests: 'write' }, 'GitHub needs contents read to compare the refs');
      if (permissions.pull_requests && fault === 'no-pr-permission') throw new GitHubError('ISSUANCE', 422);
      return { repository, permissions, repositoryId: 101, token: permissions.pull_requests ? 'synthetic-pull-key' : 'synthetic-installation-key', expiresAt: new Date(Date.now() + 3600000).toISOString() };
    }, revoke: async () => { calls.push('revoke-reader'); }, verifyInstallation: async () => {},
    close: async () => { calls.push('close-tokens'); if (fault === 'revocation') throw Error('Synthetic revocation failure'); } }),
    cloneRepository: async input => {
      calls.push(`checkout:${input.base}`);
      assert.equal(input.token, 'synthetic-installation-key', 'the checkout reads with the read-only token');
      mkdirSync(join(input.directory, 'repository'));
      writeFileSync(join(input.directory, 'repository', 'package-lock.json'), '{}');
      return join(input.directory, 'repository');
    },
  };
}

function fixtureAuthorizer({ names, fault, calls, body }: LaunchFixture): NonNullable<NonNullable<HubLaunchAdapters['github']>['authorizeIssueTask']> {
  let authorizations = 0;
  return async ({ run: identity, repository: target, compiled, options, consumer }) => {
    authorizations++; calls.push('authorize');
    assert.deepEqual(consumer, { name: names.prefix, displayName: 'Software Factory' }, 'runs are accepted only from the layout\'s workflow');
    assert.deepEqual([identity.repository, target, compiled.configuration.source.repository], [names.hub, 'example/sample-project', 'example/sample-project']);
    assert.deepEqual(options, { startLimits: { maxRunNumber: 10000, maxAttempts: 1 } }, 'the hub policy sets how many hub runs may start');
    assert.match(compiled.configuration.instructions, /Do not open pull requests or create issues yourself\.$/, 'the Factory tells its agents who opens the pull request');
    const allowed = fault !== 'authorization' && !(fault === 'second-authorization' && authorizations === 2);
    return { decision: { allowed, reason: allowed ? 'authorized' : 'author-denied', evidenceDigest: digest('evidence'), policyDigest: compiled.setupDigest, runId: '70', subjectId: 'issue:300' },
      evidence: { resource: 'repository:101', subjectId: 'issue:300', authorId: 'user:4', actorId: 'user:4', actorCapabilities: ['repository:write'],
        event: 'submitted', currentLabels: [], originalInputDigest: digest('input'), currentInputDigest: digest('input'),
        policyDigest: compiled.setupDigest, currentPolicyDigest: compiled.setupDigest, observedAt: Date.now(), open: true, runId: '70', attempt: 1 },
      targetId: 101, base: fault === 'missing-base' ? 'dev' : 'main', defaultBranch: 'main', task: { reference: 'issue-3', label: 'Issue #3', title: '[agent] Add a README', body } };
  };
}

/** OpenAI's Responses API as the model gateway reaches it: a token count, then one completed stream with its usage. */
async function syntheticModelProvider(url: string | URL | Request, request?: RequestInit): Promise<Response> {
  assert.equal((request?.headers as Record<string, string>).authorization, 'Bearer synthetic-model-key', 'only the trusted gateway holds the model key');
  if (String(url).endsWith('/input_tokens')) return Response.json({ object: 'response.input_tokens', input_tokens: 120 });
  return new Response('data: {"type":"response.completed","response":{"usage":{"input_tokens":120,"output_tokens":30}}}\n\n',
    { headers: { 'content-type': 'text/event-stream' } });
}

function fixtureExecution({ calls, fault, names, journalBytes }: LaunchFixture): Pick<HubLaunchAdapters, 'worker' | 'openGateway' | 'openModel' | 'executeCodex'> {
  let model: { respond(modelRequest: unknown): Promise<Response> } | undefined;
  return {
    worker: {
      openTofuWorker: options => ({ provision: async () => {
        calls.push('provision'); if (fault === 'provision') throw Error('Synthetic provider failure');
        return { owner: 'a'.repeat(32), containerId: 'c'.repeat(64), networkId: 'd'.repeat(64), directory: options.parent };
      }, close: async () => { calls.push('close-provisioner'); } }),
      isolateWorkerNetwork: async () => ({ address: '127.0.0.1', connect: async () => { calls.push('connect'); }, close: async () => { calls.push('close-network'); } }),
      loadWorkerSource: async () => { calls.push('load'); },
      runWorkerSetup: async (_worker, commands) => { calls.push(`setup:${commands.join(';')}`); return { exitCode: 0, seconds: 12, timedOut: false }; },
    },
    openModel: gatewayOptions => executionServices.codexModelGateway({ ...gatewayOptions, fetch: syntheticModelProvider }),
    openGateway: async input => {
      model = input.model;
      assert.ok(input.record, 'every gateway call goes in the run journal');
      if (journalBytes) input.record.record('gateway', 'tool.completed', { filler: 'a'.repeat(journalBytes) });
      assert.deepEqual(input.deniedRequests, [{ method: 'POST', path: '/github/example/sample-project/issues' }, { method: 'POST', path: '/github/example/sample-project/issues/' }]);
      return { endpoint: 'http://127.0.0.1:12345', port: 12345, token: 'f'.repeat(64),
      snapshot: () => ({ requests: 0, transferredBytes: 0 }), close: async () => { calls.push('close-gateway'); } }; },
    executeCodex: async input => {
      calls.push('execute'); if (fault === 'execution') throw Error('Synthetic worker failure');
      assert.deepEqual(input.setup, { label: 'npm ci', exitCode: 0, seconds: 12, timedOut: false }, 'the agent is told what was installed');
      assert.ok(!JSON.stringify(input).includes('synthetic-pem') && !JSON.stringify(input).includes('synthetic-model-key'));
      assert.deepEqual([input.branch, input.task.label, input.delivered, input.author.email, input.author.name],
        [`${names.prefix}/issue-3-run-70`, 'Issue #3', true, names.email, 'Software Factory'], 'the branch prefix and author address keep the layout\'s name');
      // Codex asks the model once, through the gateway.
      await (await model!.respond({ model: input.compiled.configuration.harness.model, input: [{ role: 'user', content: input.task.body }] })).text();
      return { exitCode: 0, head: 'e'.repeat(40), dirty: false, branch: input.branch };
    },
  };
}

function launchShouldFail(fault: string): boolean {
  return ['provision', 'second-authorization', 'execution', 'revocation'].includes(fault);
}

async function runLaunchCase(workflowEnvironment: NodeJS.ProcessEnv, fixture: LaunchFixture): Promise<void> {
  const adapters: HubLaunchAdapters = { github: fixtureGitHub(fixture), ...fixtureExecution(fixture) };
  if (launchShouldFail(fixture.fault)) await assert.rejects(launchFromHub(workflowEnvironment, adapters), /inspect the bounded run evidence/, fixture.fault);
  else await launchFromHub(workflowEnvironment, adapters);
}

function readRunEvidence(root: string, telemetryFile: string, { calls, fault }: LaunchFixture) {
  const output = readFileSync(join(root, 'output'), 'utf8').trim();
  const raw = readFileSync(join(output.slice('artifact_directory='.length), 'run.json'), 'utf8');
  assert.ok(!raw.includes('synthetic-pem') && !raw.includes('synthetic-model-key') && !raw.includes('synthetic-installation-key'));
  const report = JSON.parse(raw);
  const summary = readFileSync(telemetryFile, 'utf8');
  assert.doesNotMatch(summary, /synthetic-(?:pem|model-key|installation-key)/);
  const telemetry = JSON.parse(summary);
  assert.equal(telemetry.runtime, 'software-factory');
  assert.equal(telemetry.status, report.status === 'denied' ? 'denied' : launchShouldFail(fault) ? 'failed' : 'succeeded');
  if (calls.includes('execute')) assert.deepEqual(telemetry.gatewayUsage, [{ requests: 0, transferredBytes: 0 }]);
  const evidenceDirectory = output.slice('artifact_directory='.length);
  const runtimeEvidence = readFileSync(join(evidenceDirectory, 'canonical.json'), 'utf8');
  const applicationEvidence = readFileSync(join(evidenceDirectory, 'application.json'), 'utf8');
  assert.ok(!('launchPolicy' in JSON.parse(runtimeEvidence)));
  assert.ok('launchPolicy' in JSON.parse(applicationEvidence));
  assert.equal(report.runtimeArtifactDigest, digest(runtimeEvidence));
  assert.equal(report.artifactDigest, digest(applicationEvidence));
  assert.equal(report.repository, 'example/sample-project');
  return report;
}

function assertLaunchOutcome(fixture: LaunchFixture, report: Record<string, unknown>): void {
  const { fault, calls, comments } = fixture;
  if (fault === 'not-installed') { assert.equal(report.status, 'denied'); assert.match(comments[0]!, /cannot access `example\/sample-project`/); return; }
  assert.equal(calls[0], 'mint:example/sample-project:contents=read', 'verification uses a token that cannot write');
  if (fault === 'authorization') { assert.match(comments.join('\n'), /You need write access to `example\/sample-project`/); assert.ok(!calls.includes('reserve')); }
  if (fault === 'admission') { assert.match(comments.join('\n'), /3 agents are already running/); assert.ok(!calls.includes('provision')); }
  if (fault === 'none') assertSuccessfulDelivery(fixture, report);
  assertOtherLaunchReplies(fixture);
  assertCleanupAndStatus(fixture, report);
}

function assertSuccessfulDelivery({ names, calls, comments, pulls }: LaunchFixture, report: Record<string, unknown>): void {
  assert.deepEqual(calls.slice(1, 8), ['authorize', 'reserve', 'provision', 'checkout:main', 'load', 'setup:npm ci --no-audit --no-fund',
    'mint:example/sample-project:contents=write'], 'dependencies install with internet access before any write credential exists; the agent can only push');
  assert.deepEqual(report.setup, { label: 'npm ci', exitCode: 0, seconds: 12, timedOut: false });
  assert.match(comments[0]!, /Starting an agent on `example\/sample-project`/);
  assert.equal(comments[1], 'The agent opened [pull request #7](https://github.com/example/sample-project/pull/7) into `main` in `example/sample-project`: 2 commits changing 3 files. ' +
    `[Run details](https://github.com/${names.hub}/actions/runs/70)`);
  assert.deepEqual(report.push, { verified: true, branch: `${names.prefix}/issue-3-run-70`, base: 'main', commits: 2, files: 3 });
  assert.deepEqual(report.changeRequest, { number: 7, url: 'https://github.com/example/sample-project/pull/7' });
  assert.deepEqual([pulls[0]!.title, pulls[0]!.head, pulls[0]!.base], ['Add a README', `${names.prefix}/issue-3-run-70`, 'main']);
  assert.ok(String(pulls[0]!.body).startsWith(`Opened by Software Factory for [${names.hub}#3](https://github.com/${names.hub}/issues/3).`), String(pulls[0]!.body));
}

function assertOtherLaunchReplies({ fault, pulls, calls, comments }: LaunchFixture): void {
  if (fault === 'no-pr-permission') {
    assert.equal(pulls.length, 0);
    assert.match(comments[1]!, /pushed 2 commits changing 3 files.*\[Open the pull request into `main`\]\(https:\/\/github.com\/example\/sample-project\/compare\/main\.\.\.software-factory\/issue-3-run-70\?expand=1\).*lacks the \*\*Pull requests\*\* permission/);
  }
  if (fault === 'missing-base') {
    assert.match(comments[0]!, /has no branch named `dev`/);
    assert.ok(!calls.includes('reserve') && !calls.includes('provision'), 'a missing base stops before any spend');
  }
  if (fault === 'no-push') assert.match(comments[1]!, /finished without pushing any changes to `example\/sample-project`/, 'a run that pushed nothing never claims a branch');
}

function assertCleanupAndStatus({ fault, calls, comments }: LaunchFixture, report: Record<string, unknown>): void {
  if (fault === 'second-authorization') assert.ok(!calls.includes('execute') && !calls.includes('revoke-reader'));
  if (['provision', 'execution'].includes(fault)) assert.match(comments.at(-1)!, /did not complete/);
  if (fault === 'authorization' || fault === 'admission') assert.equal(comments.length, 1, 'one reply per refusal');
  if (['none', 'second-authorization', 'execution', 'revocation'].includes(fault)) assert.deepEqual(calls.slice(-4), ['close-gateway', 'close-network', 'close-tokens', 'close-provisioner']);
  assert.equal(report.status, launchStatus(fault), fault);
}

function launchStatus(fault: string): string {
  if (['none', 'no-push', 'no-pr-permission'].includes(fault)) return 'worker-completed';
  if (['authorization', 'admission', 'missing-base'].includes(fault)) return 'denied';
  return fault === 'revocation' ? 'cleanup-unconfirmed' : 'failed';
}

const workerUp = ['runtime:deployment.validated', 'runtime:deployment.worker.started', 'runtime:deployment.worker.completed'];
const tornDown = ['runtime:deployment.teardown.started', 'runtime:deployment.teardown.completed'];
const admitted = ['launch:launch.authorized', 'launch:budget.reserved', 'runtime:deployment.target', ...workerUp, 'supervisor:worker.provisioned',
  'supervisor:worker.setup.started', 'supervisor:worker.setup.completed', 'gateway:grant.issued', 'runtime:deployment.isolated', 'supervisor:worker.isolated'];
const executed = [...admitted, 'launch:launch.authorized', 'supervisor:agent.started', 'gateway:model.request.started', 'gateway:model.request.completed',
  'supervisor:agent.completed'];
const usage = ['gateway:model.usage', 'gateway:gateway.usage'];

/** The journal events each launch outcome records, as `source:type`. */
function journalEvents(fault: string): string[] {
  switch (fault) {
    case 'none': return [...executed, 'delivery:pull-request.opened', ...tornDown, 'supervisor:cleanup.completed', ...usage];
    case 'no-push': case 'no-pr-permission': return [...executed, 'delivery:pull-request.skipped', ...tornDown, 'supervisor:cleanup.completed', ...usage];
    case 'revocation': return [...executed, 'delivery:pull-request.opened', ...tornDown, 'supervisor:cleanup.failed', ...usage];
    case 'missing-base': return ['launch:launch.authorized', 'launch:launch.denied', 'supervisor:cleanup.completed'];
    case 'not-installed': case 'authorization': return ['launch:launch.denied', 'supervisor:cleanup.completed'];
    case 'admission': return ['launch:launch.authorized', 'launch:budget.denied', 'supervisor:cleanup.completed'];
    case 'provision': return ['launch:launch.authorized', 'launch:budget.reserved', 'runtime:deployment.target', ...workerUp.slice(0, 2), 'runtime:deployment.worker.failed', 'supervisor:run.failed',
      ...tornDown, 'supervisor:cleanup.completed'];
    case 'second-authorization': return [...admitted, 'launch:launch.denied', 'supervisor:run.failed', ...tornDown, 'supervisor:cleanup.completed', ...usage];
    case 'execution': return [...admitted, 'launch:launch.authorized', 'supervisor:agent.started', 'supervisor:agent.failed', 'supervisor:run.failed',
      ...tornDown, 'supervisor:cleanup.completed', ...usage];
    default: throw Error(`No journal expectation for ${fault}`);
  }
}

/** One journal per task run, in the history the launch environment names: what ran, where, who launched it, and what it delivered. */
function assertRunJournal(historyDirectory: string, { fault }: LaunchFixture, report: Record<string, unknown>): void {
  const { runs } = listRunHistory(historyDirectory);
  assert.equal(runs.length, 1, fault);
  const journal = readRunHistory(runs[0]!.runId, historyDirectory)!;
  const raw = ['run.json', 'events.jsonl'].map(name => readFileSync(join(historyDirectory, journal.run.runId, name), 'utf8')).join('\n');
  assert.doesNotMatch(raw, /synthetic-(?:pem|model-key|installation-key|pull-key|actions-key)|f{64}|Add a README/, 'no credential, gateway token or task text');
  assert.deepEqual([journal.run.runtime, journal.run.harness, journal.run.worker], ['software-factory',
    { name: 'codex', version: '0.159.2', model: 'gpt-6-astra' }, { image: `example/worker@sha256:${'a'.repeat(64)}`, cpu: 2, memoryMiB: 4096, timeoutSeconds: 900 }]);
  assert.deepEqual(journal.run.limits, { maxModelRequests: JSON.parse(policy).limits.maxModelRequests, maxModelCostMicrousdPerRun: JSON.parse(policy).limits.maxModelCostMicrousdPerRun });
  assert.equal(journal.run.configurationDigest, report.runtimeArtifactDigest, 'the journal names the compiled runtime artifact');
  assert.equal(journal.run.status, report.status === 'denied' ? 'denied' : launchShouldFail(fault) ? 'failed' : 'succeeded');
  assert.deepEqual(journal.events.map(event => `${event.source}:${event.type}`), journalEvents(fault), fault);
  assertJournalDetails(journal, fault);
}

function assertJournalDetails({ events }: RunJournalRecord, fault: string): void {
  const data = (type: string) => events.filter(event => event.type === type).map(event => event.data);
  if (fault === 'authorization') assert.deepEqual(data('launch.denied'), [{ stage: 'authorization', reason: 'author-denied', subjectId: 'issue:300', actorId: 'user:4' }]);
  if (fault === 'not-installed') assert.deepEqual(data('launch.denied'), [{ stage: 'authorization', reason: 'target-unreachable' }]);
  if (fault === 'missing-base') assert.deepEqual(data('launch.denied'), [{ stage: 'base', reason: 'missing-base' }]);
  if (fault === 'admission') assert.deepEqual(data('budget.denied'), [{ reason: 'concurrency-limit' }]);
  if (fault === 'second-authorization') assert.deepEqual(data('launch.denied'), [{ stage: 'final-authorization', reason: 'author-denied', subjectId: 'issue:300', actorId: 'user:4', inputChanged: false }]);
  if (['provision', 'second-authorization', 'execution'].includes(fault)) assert.deepEqual(data('run.failed'),
    [{ phase: { provision: 'provisioning', 'second-authorization': 'final-authorization', execution: 'execution' }[fault] }]);
  if (fault === 'no-push') assert.deepEqual(data('pull-request.skipped'), [{ repository: 'example/sample-project', reason: 'no-commits' }]);
  if (fault === 'no-pr-permission') assert.deepEqual(data('pull-request.skipped'), [{ repository: 'example/sample-project', reason: 'permission' }]);
  if (fault === 'revocation') assert.deepEqual(data('cleanup.failed'), [{ components: 4, unconfirmed: 'github-tokens' }]);
  if (fault !== 'none') return;
  assert.deepEqual(data('launch.authorized'), [{ stage: 'authorization', reason: 'authorized', subjectId: 'issue:300', actorId: 'user:4' },
    { stage: 'final-authorization', reason: 'authorized', subjectId: 'issue:300', actorId: 'user:4', inputChanged: false }]);
  assert.deepEqual(data('deployment.target'), [{ hosting: 'github', isolation: 'docker' }]);
  assert.deepEqual(data('grant.issued'), [{ repository: 'example/sample-project', permissions: 'contents=write' }]);
  assert.deepEqual(data('worker.setup.completed'), [{ exitCode: 0, seconds: 12, timedOut: false }]);
  assert.deepEqual(data('agent.completed'), [{ exitCode: 0 }]);
  const [completed] = data('model.request.completed');
  assert.deepEqual({ ...completed, durationMs: 0 }, { requestId: 1, model: 'gpt-6-astra', outcome: 'completed', durationMs: 0,
    usage: { inputTokens: 120, cachedInputTokens: 0, outputTokens: 30, reasoningTokens: 0 } });
  assert.deepEqual(data('model.usage')[0]!.usage, { inputTokens: 120, cachedInputTokens: 0, outputTokens: 30, reasoningTokens: 0 });
  assert.deepEqual(data('pull-request.opened'), [{ repository: 'example/sample-project', number: 7 }]);
  assert.deepEqual(data('cleanup.completed'), [{ components: 4 }]);
}
