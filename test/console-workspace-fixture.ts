import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RuntimeConfiguration } from '../src/configuration/runtime-configuration.js';
import type { AuthorityEdge, AuthorityGraph, AuthorityNode } from '../src/permissions/authority-graph.js';
import type { PreflightCheck } from '../src/permissions/tool-preflight.js';
import type { RunJournalEvent, RunJournalSummary } from '../src/telemetry/run-journal.js';

/**
 * Writes generated journals and configuration files into a private temporary directory, for the console's tests.
 * The console reads them through the same SDK readers it uses for real history.
 */
export interface ConsoleWorkspaceFixture {
  historyDirectory: string;
  configurationDirectory: string;
  remove(): void;
}

interface FixtureTool { name: string; provider: string; operation: string; description: string; resourceFields: string[];
  properties: Record<string, unknown>; credential: { provider: string; resource: string; key: string; assignment: string } }
interface FixtureRevision { grants: { tool: string; resources: Record<string, string[]>; arguments?: Record<string, string[]> }[]; checks: PreflightCheck[] }
interface FixtureRuntime {
  id: string; subject: string; model: string; version: string; image: string; cpu: number; memoryMiB: number; timeoutSeconds: number;
  hosting: string; isolation: string; location: string; tools: FixtureTool[]; revisions: FixtureRevision[];
  calls: { tool: string; target: Record<string, string>; chance?: number }[]; runs: number; failureRate: number; instructions: string;
  definition?: Partial<RuntimeConfiguration>;
}

const DAY_MS = 86_400_000;
const FIXTURE_LIMITS = { maxModelRequests: 24, maxModelCostMicrousdPerRun: 1_500_000 };

export function createConsoleWorkspaceFixture(now = Date.now()): ConsoleWorkspaceFixture {
  const root = mkdtempSync(join(tmpdir(), 'ii-runtime-console-fixture-'));
  const historyDirectory = join(root, 'history');
  const configurationDirectory = join(root, 'definitions');
  mkdirSync(historyDirectory, { mode: 0o700 });
  mkdirSync(configurationDirectory, { mode: 0o700 });
  const random = seeded(7);
  for (const runtime of fixtureRuntimes(now)) {
    const project = join(historyDirectory, runtime.id);
    mkdirSync(project, { mode: 0o700 });
    for (let index = 0; index < runtime.runs; index++) writeRun(project, runtime, { index, now, random });
    if (runtime.definition) writeFileSync(join(configurationDirectory, `${runtime.id}.runtime.json`), JSON.stringify(definitionOf(runtime), null, 2));
  }
  return { historyDirectory, configurationDirectory, remove: () => rmSync(root, { recursive: true, force: true }) };
}

function writeRun(project: string, runtime: FixtureRuntime, { index, now, random }: { index: number; now: number; random: () => number }): void {
  const live = index === 0 && runtime.id === 'release-notes';
  const startedAtMs = live ? now - 4 * 60_000 : now - Math.floor(random() * 13.5 * DAY_MS) - 60_000;
  const revisionIndex = Math.min(runtime.revisions.length - 1, Math.floor((1 - (now - startedAtMs) / (14 * DAY_MS)) * runtime.revisions.length));
  const revision = runtime.revisions[revisionIndex]!;
  const runId = `${startedAtMs}-${uuid(`${runtime.id}-${index}`)}`;
  const blocked = revision.checks.some(check => check.status === 'finding' && check.severity === 'high');
  const status = live ? 'started' : blocked ? 'denied' : random() < runtime.failureRate ? 'failed' : random() < 0.04 ? 'cancelled' : 'succeeded';
  const { events, durationMs } = runEvents(runtime, revision, { startedAtMs, status, random });
  const summary: RunJournalSummary = {
    schemaVersion: 1, runId, runtime: runtime.id, status: status as RunJournalSummary['status'], startedAt: new Date(startedAtMs).toISOString(),
    harness: { name: 'codex', version: runtime.version, model: runtime.model },
    worker: { image: runtime.image, cpu: runtime.cpu, memoryMiB: runtime.memoryMiB, timeoutSeconds: runtime.timeoutSeconds },
    limits: FIXTURE_LIMITS,
    configurationDigest: `sha256:${createHash('sha256').update(`${runtime.id}:${revisionIndex}`).digest('hex')}`,
    ...(status === 'started' ? {} : { finishedAt: new Date(startedAtMs + durationMs).toISOString(), durationMs, droppedEvents: 0 }),
  };
  const directory = join(project, runId);
  mkdirSync(directory, { mode: 0o700 });
  writeFileSync(join(directory, 'run.json'), JSON.stringify(summary), { mode: 0o600 });
  writeFileSync(join(directory, 'events.jsonl'), events.map(event => JSON.stringify(event)).join('\n') + '\n', { mode: 0o600 });
}

function runEvents(runtime: FixtureRuntime, revision: FixtureRevision, { startedAtMs, status, random }: { startedAtMs: number; status: string; random: () => number }) {
  const events: RunJournalEvent[] = [];
  let clock = startedAtMs;
  const at = (source: string, type: string, data: Record<string, unknown> = {}, advanceMs = 0) => {
    clock += advanceMs;
    events.push({ timestamp: new Date(clock).toISOString(), source, type, data });
  };
  at('runtime', 'deployment.target', { hosting: runtime.hosting, isolation: runtime.isolation, location: runtime.location }, 40);
  // What the SDK records: the report from preflightTools, then the admission decision from admitToolSession.
  at('runtime', 'preflight.completed', preflightReport(runtime, revision, clock), 430 + Math.floor(random() * 900));
  const decided = (statuses: string[]) => revision.checks.filter(check => statuses.includes(check.status)).map(check => check.id);
  if (status === 'denied') {
    at('runtime', 'admission.denied', { ...toolSession(runtime, revision), reason: 'PREFLIGHT_REQUIREMENT_UNMET', failedChecks: decided(['finding', 'unknown']) }, 20);
    return { events, durationMs: clock - startedAtMs + 15 };
  }
  // These applications require every check that could pass and leave the rest advisory.
  at('runtime', 'tools.admitted', { ...toolSession(runtime, revision), requiredChecks: decided(['clear', 'not-applicable']) }, 10);
  const teardown = deployment(runtime, { at, workerMs: 2_000 + Math.floor(random() * 9_000), pace: seeded(startedAtMs % 65_536) });
  at('runtime', 'deployment.isolated', {}, 600);
  at('runtime', 'agent.started', { id: 'agent-1' }, 300);
  agentActivity(runtime, revision, { at, random, status });
  if (status === 'started') return { events, durationMs: 0 };
  at('runtime', status === 'failed' ? 'agent.failed' : 'agent.completed', { id: 'agent-1' }, 500);
  at('gateway', 'model.usage', usageSnapshot(events), 50);
  teardown();
  return { events, durationMs: clock - startedAtMs + 120 };
}

type At = (source: string, type: string, data?: Record<string, unknown>, advanceMs?: number) => void;

/** The steps an execution target records. Only a runtime with its own machine compiles, plans and starts a host. Returns the teardown. */
function deployment(runtime: FixtureRuntime, { at, workerMs, pace }: { at: At; workerMs: number; pace: () => number }): () => void {
  const hosted = runtime.hosting !== 'github';
  const host = hosted ? { provider: runtime.hosting, location: runtime.location } : {};
  const worker = { isolation: runtime.isolation, cpu: runtime.cpu, memoryMiB: runtime.memoryMiB, timeoutSeconds: runtime.timeoutSeconds };
  const digest = (part: string) => createHash('sha256').update(`${runtime.id}:${part}`).digest('hex');
  const stage = (name: string, details: Record<string, unknown>, durationMs: number, outcome: Record<string, unknown> = {}) => {
    at('runtime', `deployment.${name}.started`, details, 30);
    at('runtime', `deployment.${name}.completed`, { ...details, ...outcome, durationMs }, durationMs);
  };
  at('runtime', 'deployment.validated', { configurationDigest: `sha256:${digest('setup')}` }, 20);
  if (hosted) {
    at('runtime', 'deployment.compiled', { provider: runtime.hosting, configurationDigest: `sha256:${digest('host')}`, files: 'cloud-init.yaml, main.tf.json' }, 12);
    stage('plan', {}, 3_000 + Math.floor(pace() * 3_000), { planDigest: digest(`plan:${pace()}`) });
    stage('host', host, 28_000 + Math.floor(pace() * 20_000));
  }
  stage('worker', worker, workerMs);
  return () => stage('teardown', host, hosted ? 14_000 + Math.floor(pace() * 9_000) : 900);
}

function agentActivity(runtime: FixtureRuntime, revision: FixtureRevision, { at, random, status }: { at: At; random: () => number; status: string }): void {
  let requestId = 0;
  const modelTurn = () => {
    requestId++;
    at('gateway', 'model.request.started', { requestId, model: runtime.model }, 200);
    const inputTokens = 4_000 + Math.floor(random() * 18_000);
    at('gateway', 'model.request.completed', { requestId, model: runtime.model, outcome: 'completed', durationMs: 0,
      usage: { inputTokens, cachedInputTokens: Math.floor(inputTokens * 0.6), outputTokens: 300 + Math.floor(random() * 1_800), reasoningTokens: Math.floor(random() * 900) } },
    1_500 + Math.floor(random() * 6_000));
  };
  modelTurn();
  if (random() < 0.35) at('codex', 'thread.discovered', { threadId: `sub-${requestId}`, parentThreadId: 'main', name: 'explorer' }, 300);
  const calls = runtime.calls.slice(0, status === 'started' ? 1 : runtime.calls.length).filter(call => random() < (call.chance ?? 1));
  calls.forEach((call, index) => {
    const callId = uuid(`${runtime.id}-${index}-${random()}`);
    at('gateway', 'tool.started', { callId, tool: call.tool, ...call.target }, 400);
    const verdict = grantAllows(revision, call) ? (random() < 0.05 ? 'failed' : 'allowed') : 'refused';
    const durationMs = verdict === 'refused' ? 4 + Math.floor(random() * 8) : 80 + Math.floor(random() * 900);
    at('gateway', 'tool.completed', { callId, tool: call.tool, ...call.target, verdict, status: verdict === 'allowed' ? 200 : verdict === 'refused' ? 403 : 502, durationMs }, durationMs);
    modelTurn();
  });
}

function grantAllows(revision: FixtureRevision, call: FixtureRuntime['calls'][number]): boolean {
  return revision.grants.some(grant => grant.tool === call.tool &&
    Object.entries(grant.resources).every(([field, values]) => values.includes(call.target[field] ?? '')));
}

function usageSnapshot(events: readonly RunJournalEvent[]): Record<string, unknown> {
  const usage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningTokens: 0 };
  const completed = events.filter(event => event.type === 'model.request.completed');
  for (const event of completed) for (const key of Object.keys(usage) as (keyof typeof usage)[]) usage[key] += (event.data.usage as typeof usage)[key];
  return { generationRequests: completed.length, reportedRequests: completed.length, usageComplete: true, reservedMicrousd: usage.inputTokens * 2 + usage.outputTokens * 12, usage };
}

function toolSession(runtime: FixtureRuntime, revision: FixtureRevision): Record<string, unknown> {
  const used = runtime.tools.filter(tool => revision.grants.some(grant => grant.tool === tool.name));
  return {
    subject: runtime.subject,
    tools: used.map(tool => ({ name: tool.name, provider: tool.provider, operation: tool.operation, description: tool.description,
      resourceFields: tool.resourceFields, inputSchema: { type: 'object', additionalProperties: false, required: Object.keys(tool.properties), properties: tool.properties } })),
    grants: revision.grants.map(grant => ({ subject: runtime.subject, tool: grant.tool, resources: grant.resources, arguments: grant.arguments ?? {} })),
    credentials: used.map(tool => tool.credential),
  };
}

function preflightReport(runtime: FixtureRuntime, revision: FixtureRevision, evaluatedAt: number): Record<string, unknown> {
  return { configurationDigest: `sha256:${createHash('sha256').update(JSON.stringify(revision.grants)).digest('hex')}`, evaluatedAt,
    expiresAt: evaluatedAt + 300_000, checks: revision.checks.map(check => ({ ...check, evidence: check.evidence.map(item => ({ ...item, observedAt: evaluatedAt - 2_000 })) })),
    coverage: revision.checks.some(check => check.status === 'unknown') ? 'partial' : 'supported-checks-complete', exhaustive: false };
}

function definitionOf(runtime: FixtureRuntime): RuntimeConfiguration {
  return {
    schemaVersion: 2, id: runtime.id, revision: String(runtime.revisions.length),
    instructions: runtime.instructions, harness: { name: 'codex', version: runtime.version, model: runtime.model },
    environment: { provider: runtime.isolation as 'docker', hosting: hostingOf(runtime), image: runtime.image, cpu: runtime.cpu, memoryMiB: runtime.memoryMiB },
    credentialBindings: runtime.tools.map(tool => tool.credential),
    limits: { enabled: true, maxConcurrent: 2, maxRunsPerSubject: 20, maxRunsPerMonth: 300, timeoutMinutes: Math.ceil(runtime.timeoutSeconds / 60),
      ...FIXTURE_LIMITS, maxInputTokensPerRequest: 64_000, maxOutputTokensPerRequest: 4_000,
      maxCostMicrousdPerMonth: 120_000_000, inputMicrousdPerMillionTokens: 2_000_000, outputMicrousdPerMillionTokens: 12_000_000, computeMicrousdPerMinute: 8_000 },
    ...runtime.definition,
  } as RuntimeConfiguration;
}

/** This VM hosting uses placeholder infrastructure values; the console never deploys it. */
function hostingOf(runtime: FixtureRuntime): RuntimeConfiguration['environment']['hosting'] {
  if (runtime.hosting === 'github') return { provider: 'github' };
  return { provider: runtime.hosting as 'gcp', infrastructure: {}, providerConfiguration: { region: runtime.location },
    executorImage: `ghcr.io/sample/executor@sha256:${'e'.repeat(64)}`, ssh: { user: 'operator', identityFile: '/path/to/ssh-key', knownHostsFile: '/path/to/known-hosts' } };
}

function check(id: string, provider: string, status: PreflightCheck['status'], severity: PreflightCheck['severity'],
  summary: string, more: Partial<Pick<PreflightCheck, 'tools' | 'path' | 'limitations' | 'graph'>> & { evidence?: string[] } = {}): PreflightCheck {
  return { id, provider, status, severity, summary, tools: more.tools ?? [], path: more.path ?? [], ...(more.graph ? { graph: more.graph } : {}),
    evidence: (more.evidence ?? []).map(resource => ({ source: `${provider}-inventory`, observedAt: 0, resource })), limitations: more.limitations ?? [] };
}

/** Where the release-notes grants lead. With a deployer the grant includes the release workflow; without one it was narrowed to the changelog. */
function releaseGraph(agent: string, deployer?: string): AuthorityGraph {
  const nodes: AuthorityNode[] = [{ id: 'agent', kind: 'agent', name: agent }, { id: 'grant', kind: 'grant', name: 'contents.write', detail: 'sample-org/widgets @ main' },
    { id: 'changelog', kind: 'file', name: 'CHANGELOG.md' }];
  const edges: AuthorityEdge[] = [{ from: 'agent', to: 'grant', escalates: !!deployer }, { from: 'grant', to: 'changelog', escalates: false }];
  if (!deployer) return { nodes, edges };
  nodes.push({ id: 'file', kind: 'file', name: 'release.yml', detail: '.github/workflows' }, { id: 'job', kind: 'workflow', name: 'release.yml', detail: 'on: push · job publish' },
    { id: 'secret', kind: 'secret', name: 'NPM_TOKEN', detail: 'stored secret' }, { id: 'identity', kind: 'identity', name: deployer, detail: 'gcp via id-token: write' },
    { id: 'role', kind: 'authority', name: 'roles/run.admin', detail: 'sample-shop' });
  for (const [from, to] of [['grant', 'file'], ['file', 'job'], ['job', 'secret'], ['job', 'identity'], ['identity', 'role']] as const) edges.push({ from, to, escalates: true });
  return { nodes, edges };
}

function stringProperties(...names: string[]): Record<string, unknown> {
  return Object.fromEntries(names.map(name => [name, { type: 'string', maxLength: 512 }]));
}

function fixtureRuntimes(now: number): FixtureRuntime[] {
  void now;
  const githubRead: FixtureTool = { name: 'readRepository', provider: 'github', operation: 'contents.read', description: 'Read files and history from one repository.',
    resourceFields: ['repository'], properties: stringProperties('repository', 'path'), credential: { provider: 'github', resource: 'app-installation-sample', key: 'installation-token', assignment: 'GITHUB_READ_TOKEN' } };
  const githubWrite: FixtureTool = { name: 'writeRepository', provider: 'github', operation: 'contents.write', description: 'Commit file changes to one branch of one repository.',
    resourceFields: ['repository', 'path'], properties: stringProperties('repository', 'path', 'branch'), credential: { provider: 'github', resource: 'app-installation-sample', key: 'contents-write-token', assignment: 'GITHUB_WRITE_TOKEN' } };
  const logs: FixtureTool = { name: 'listLogEntries', provider: 'gcp', operation: 'logging.entries.list', description: 'List log entries for one Cloud Run service or function.',
    resourceFields: ['resourceName'], properties: stringProperties('resourceName', 'filter'), credential: { provider: 'gcp', resource: 'log-reader-sample', key: 'access-token', assignment: 'GCP_LOGGING_TOKEN' } };
  const lambdaRead: FixtureTool = { name: 'getFunction', provider: 'aws', operation: 'lambda.GetFunctionConfiguration', description: 'Read the configuration of one Lambda function.',
    resourceFields: ['functionName'], properties: stringProperties('functionName'), credential: { provider: 'aws', resource: 'role-boundary-reader', key: 'session', assignment: 'AWS_SESSION' } };
  const lambdaUpdate: FixtureTool = { name: 'updateFunctionCode', provider: 'aws', operation: 'lambda.UpdateFunctionCode', description: 'Upload new code to one Lambda function.',
    resourceFields: ['functionName'], properties: stringProperties('functionName', 's3Key'), credential: { provider: 'aws', resource: 'role-deployer', key: 'session', assignment: 'AWS_DEPLOY_SESSION' } };
  const assets: FixtureTool = { name: 'readAsset', provider: 'storage', operation: 'objects.get', description: 'Read one source asset from a bucket.',
    resourceFields: ['bucket', 'object'], properties: stringProperties('bucket', 'object'), credential: { provider: 'storage', resource: 'media-bucket-sample', key: 'read-key', assignment: 'ASSET_READ_KEY' } };
  const renders: FixtureTool = { name: 'writeRender', provider: 'storage', operation: 'objects.put', description: 'Write one rendered output to a bucket prefix.',
    resourceFields: ['bucket', 'object'], properties: stringProperties('bucket', 'object'), credential: { provider: 'storage', resource: 'media-bucket-sample', key: 'write-key', assignment: 'RENDER_WRITE_KEY' } };

  const deployer = 'release@sample-shop.iam.gserviceaccount.com';
  const workflowPath = ['contents.write sample-org/widgets@main:.github/workflows/release.yml', 'sample-org/widgets@main:.github/workflows/release.yml#publish',
    `assumes gcp ${deployer} via OIDC`, 'gcp:roles/run.admin sample-shop (declared in policy, not provider-evaluated)'];
  return [
    { id: 'log-triage', subject: 'log-triage-agent', model: 'gpt-5.6-terra', version: '0.159.2', image: 'node:22-bookworm@sha256:4b2f375414bad29ffa01fbbc2147fec6f5706927e54abd8c278d7a97ca48afbf', cpu: 1, memoryMiB: 2048, timeoutSeconds: 600,
      hosting: 'gcp', isolation: 'docker', location: 'us-central1', tools: [logs],
      instructions: 'Read the last hour of checkout service logs, group the errors by cause and report the top three with sample entries.', runs: 46, failureRate: 0.08, definition: {},
      revisions: [{ grants: [{ tool: 'listLogEntries', resources: { resourceName: ['projects/sample-shop/services/checkout'] } }],
        checks: [check('gcp.identity-access', 'gcp', 'clear', 'info', 'The token reaches only logging.entries.list on the granted service.', { tools: ['listLogEntries'], evidence: ['projects/sample-shop/services/checkout'] }),
          check('gcp.policy-expansion', 'gcp', 'clear', 'info', 'No role on the reader identity can expand its own policy.', { tools: ['listLogEntries'], evidence: ['serviceAccounts/log-reader-sample'] })] }],
      calls: [{ tool: 'listLogEntries', target: { resourceName: 'projects/sample-shop/services/checkout' } }, { tool: 'listLogEntries', target: { resourceName: 'projects/sample-shop/services/payments' }, chance: 0.3 }] },
    { id: 'release-notes', subject: 'release-notes-agent', model: 'gpt-5.6-terra', version: '0.159.2', image: 'node:22-bookworm@sha256:4b2f375414bad29ffa01fbbc2147fec6f5706927e54abd8c278d7a97ca48afbf', cpu: 2, memoryMiB: 4096, timeoutSeconds: 900,
      hosting: 'github', isolation: 'docker', location: 'ubuntu-24.04', tools: [githubRead, githubWrite],
      instructions: 'Summarize merged pull requests since the last tag and add a release entry to CHANGELOG.md on the release-notes branch.', runs: 31, failureRate: 0.1, definition: {},
      revisions: [
        { grants: [{ tool: 'readRepository', resources: { repository: ['sample-org/widgets'] } }, { tool: 'writeRepository', resources: { repository: ['sample-org/widgets'], path: ['CHANGELOG.md', '.github/workflows/release.yml'] } }],
          checks: [check('github.coverage', 'github', 'clear', 'info', 'Every granted operation is assessed.', { tools: ['readRepository', 'writeRepository'] }),
            check('github.workflow-definition', 'github', 'finding', 'warning', 'The agent can change a workflow definition.', { tools: ['writeRepository'], path: workflowPath.slice(0, 2), evidence: ['sample-org/widgets/.github/workflows/release.yml'] }),
            check('github.workflow-execution', 'github', 'finding', 'high', `Potential escalation: the agent can edit .github/workflows/release.yml, which defines the publish job and runs on push. That job reads secrets.NPM_TOKEN and requests ${deployer}. Triggers and protections still need verification.`,
              { tools: ['writeRepository'], path: workflowPath, graph: releaseGraph('release-notes-agent', deployer), evidence: ['sample-org/widgets/.github/workflows/release.yml', 'secret NPM_TOKEN'], limitations: ['Known-pattern snapshot assessment, not complete GitHub Actions reachability.'] })] },
        { grants: [{ tool: 'readRepository', resources: { repository: ['sample-org/widgets'] } }, { tool: 'writeRepository', resources: { repository: ['sample-org/widgets'], path: ['CHANGELOG.md'] }, arguments: { branch: ['release-notes'] } }],
          checks: [check('github.coverage', 'github', 'clear', 'info', 'Every granted operation is assessed.', { tools: ['readRepository', 'writeRepository'] }),
            check('github.workflow-definition', 'github', 'clear', 'info', 'The exact path grants exclude workflow and local action definitions.', { tools: ['writeRepository'], evidence: ['sample-org/widgets'] }),
            check('github.workflow-execution', 'github', 'clear', 'info', 'No granted path is executed by a workflow.', { tools: ['writeRepository'], graph: releaseGraph('release-notes-agent'), limitations: ['Known-pattern snapshot assessment, not complete GitHub Actions reachability.'] })] }],
      calls: [{ tool: 'readRepository', target: { repository: 'sample-org/widgets', path: 'CHANGELOG.md' } }, { tool: 'writeRepository', target: { repository: 'sample-org/widgets', path: 'CHANGELOG.md' } },
        { tool: 'writeRepository', target: { repository: 'sample-org/widgets', path: 'package.json' }, chance: 0.4 }] },
    { id: 'deploy-checker', subject: 'deploy-checker-agent', model: 'gpt-5.6-mini', version: '0.158.0', image: 'ghcr.io/sample/checker@sha256:2beec31a05676f621a33a7d77c03c9e267a3e7ad1ed6db044ef7382bba943b32', cpu: 1, memoryMiB: 1024, timeoutSeconds: 300,
      hosting: 'aws', isolation: 'openshell', location: 'us-east-1', tools: [lambdaRead, lambdaUpdate],
      instructions: 'Compare the staging and production function configurations and deploy the approved build to staging.', runs: 22, failureRate: 0.05,
      revisions: [{ grants: [{ tool: 'getFunction', resources: { functionName: ['checkout-api', 'payments-api'] } }, { tool: 'updateFunctionCode', resources: { functionName: ['checkout-api-staging'] } }],
        checks: [check('aws.identity-access', 'aws', 'clear', 'info', 'The reader role is limited to GetFunctionConfiguration.', { tools: ['getFunction'], evidence: ['role/boundary-reader'] }),
          check('aws.lambda-code-role', 'aws', 'unknown', 'warning', 'The execution role of checkout-api-staging could not be read.', { tools: ['updateFunctionCode'], path: ['updateFunctionCode on checkout-api-staging', 'function runs as an unread execution role'], limitations: ['The inventory collector lacked iam:GetRole.'] }),
          check('aws.policy-expansion', 'aws', 'clear', 'info', 'No granted operation can attach or edit policies.', { tools: ['getFunction', 'updateFunctionCode'] })] }],
      calls: [{ tool: 'getFunction', target: { functionName: 'checkout-api' } }, { tool: 'getFunction', target: { functionName: 'orders-api' }, chance: 0.35 }, { tool: 'updateFunctionCode', target: { functionName: 'checkout-api-staging' } }] },
    { id: 'video-render', subject: 'render-agent', model: 'gpt-5.6-terra', version: '0.157.4', image: 'ghcr.io/sample/render@sha256:473ba60a949f07aecabfe9c258c2baeb02a62b75cc5430a71426ceae37a20b71', cpu: 4, memoryMiB: 8192, timeoutSeconds: 3600,
      hosting: 'hetzner', isolation: 'docker', location: 'nbg1', tools: [assets, renders],
      instructions: 'Render the launch video at 1080p from the raw footage and logo, then write the output to the renders prefix.', runs: 18, failureRate: 0.22, definition: {},
      revisions: [{ grants: [{ tool: 'readAsset', resources: { bucket: ['sample-media'], object: ['raw/launch.mov', 'raw/logo.png'] } }, { tool: 'writeRender', resources: { bucket: ['sample-media'], object: ['renders/launch-1080p.mp4'] } }],
        checks: [check('storage.coverage', 'storage', 'not-applicable', 'info', 'No provider inspector is configured for storage.', { tools: ['readAsset', 'writeRender'] })] }],
      calls: [{ tool: 'readAsset', target: { bucket: 'sample-media', object: 'raw/launch.mov' } }, { tool: 'readAsset', target: { bucket: 'sample-media', object: 'raw/logo.png' } },
        { tool: 'writeRender', target: { bucket: 'sample-media', object: 'renders/launch-1080p.mp4' } }] },
  ];
}

function uuid(seed: string): string {
  const hex = createHash('sha256').update(seed).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) % 4_294_967_296;
    return state / 4_294_967_296;
  };
}
