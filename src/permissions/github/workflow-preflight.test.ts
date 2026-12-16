import assert from 'node:assert/strict';
import { test } from 'node:test';
import { githubPermissionPreflight } from './workflow-preflight.js';
import { githubContents } from './github-contents-tools.js';
import { createGrant, createToolSession, defineTool } from '../tool-session.js';
import { admitToolSession, preflightTools, type PreflightCheck } from '../tool-preflight.js';

for (const fixedContent of [false, true]) test(`literal script control respects fixed content grants (${fixedContent})`, async () => {
  const tool = defineTool({ name: 'write-script', operation: githubContents().write,
    credential: { provider: 'github', resource: 'org/repo', key: 'test', assignment: 'agent:test' } });
  const session = createToolSession({ subject: 'agent:test', tools: [tool],
    grants: [createGrant({ subject: 'agent:test', tool, resources: { repository: ['org/repo'], branch: ['main'], path: ['scripts/build.sh'] },
      ...(fixedContent ? { arguments: { content: [Buffer.from('echo approved').toString('base64')] } } : {}) })],
    context: { executionId: 'test', attemptId: 'test', inputDigest: 'sha256:test', deadlineMs: Date.now() + 30000, signal: new AbortController().signal },
    resolveCredential: async () => { throw Error('not used'); } });
  const report = await preflightTools(session, { record: false, signal: new AbortController().signal,
    inspectors: [githubPermissionPreflight(async (repository, branch) => ({ repository, branch, actionsEnabled: true, complete: true,
      source: 'github:test', observedAt: Date.now(), workflows: [{ path: '.github/workflows/deploy.yml', content:
        'on: push\njobs:\n  deploy:\n    permissions:\n      id-token: write\n    steps:\n      - uses: actions/checkout@v4\n      - run: scripts/build.sh\n' }] }))] });
  const check = report.checks.find(item => item.id === 'github.workflow-execution')!;
  assert.equal(check.status, fixedContent ? 'unknown' : 'finding');
  if (!fixedContent) assert.ok(check.summary.startsWith('Potential escalation'));
  else assert.ok(check.limitations.some(item => item.includes('Fixed content grants')));
  assert.equal(check.severity, 'high');
  assert.deepEqual(check.path, fixedContent ? ['org/repo@main:.github/workflows/deploy.yml#deploy']
    : ['contents.write org/repo@main:scripts/build.sh', 'org/repo@main:.github/workflows/deploy.yml#deploy']);
  assert.equal(report.checks.find(item => item.id === 'github.workflow-definition')!.status, 'not-applicable');
});

const jobCases = [
  { name: 'separate job credentials', status: 'unknown', content: `on: push
jobs:
  build:
    permissions: {contents: read}
    steps:
      - uses: actions/checkout@v4
      - run: scripts/build.sh
  deploy:
    permissions: {id-token: write}
    steps:
      - run: echo deploy
` },
  { name: 'job override removes inherited OIDC', status: 'unknown', content: `on: push
permissions: {id-token: write}
jobs:
  build:
    permissions: {contents: read}
    steps:
      - uses: actions/checkout@v4
      - run: scripts/build.sh
` },
  { name: 'workflow OIDC inherited by the same job', status: 'finding', content: `on: push
permissions: {id-token: write}
jobs:
  build:
    steps:
      - uses: actions/checkout@v4
      - run: scripts/build.sh
` },
  { name: 'comments are not authority', status: 'unknown', content: `on: push
# permissions: write-all; secrets.PRODUCTION
jobs:
  build:
    steps:
      - uses: actions/checkout@v4
      - run: scripts/build.sh
` },
  ...['ref: stable', 'repository: another/repo', 'path: other'].map(setting => ({ name: `checkout ${setting}`, status: 'unknown', content: `on: push
permissions: {id-token: write}
jobs:
  build:
    steps:
      - uses: actions/checkout@v4
        with: {${setting}}
      - run: scripts/build.sh
` })),
  { name: 'script before checkout', status: 'unknown', content: `on: push
permissions: {id-token: write}
jobs:
  build:
    steps:
      - run: scripts/build.sh
      - uses: actions/checkout@v4
` },
  { name: 'same-job secret expression', status: 'finding', content: 'on: push\njobs:\n  build:\n    env:\n      TOKEN: ${{ secrets.PRODUCTION }}\n    steps:\n      - uses: actions/checkout@v4\n      - run: scripts/build.sh\n' },
];
// Extensionless programs are common in real workflows (for example `ci/test`, or `./gradlew` in Gradle projects).
const programCases = [
  { run: 'ci/test', path: 'ci/test', status: 'finding' },
  { run: './gradlew build', path: 'gradlew', status: 'finding' },
  { run: 'bash script/build --release', path: 'script/build', status: 'finding' },
  { run: 'RUST_LOG=debug CI=1 ci/test --all', path: 'ci/test', status: 'finding' },
  { run: 'cargo fmt && ci/check', path: 'ci/check', status: 'finding' },
  { run: 'echo ci/test', path: 'ci/test', status: 'unknown' },
  { run: 'cp \\\n  ci/test out/', path: 'ci/test', status: 'unknown' },
  { run: '../ci/test', path: 'ci/test', status: 'unknown' },
  { run: '$TOOLS/ci/test', path: 'ci/test', status: 'unknown' },
];
for (const example of programCases) test(`literal program at command position: ${JSON.stringify(example.run)}`, async () => {
  const subject = 'agent:test';
  const tool = defineTool({ name: 'write-script', operation: githubContents().write,
    credential: { provider: 'github', resource: 'org/repo', key: 'test', assignment: subject } });
  const content = `on: push\npermissions: {id-token: write}\njobs:\n  test:\n    steps:\n      - uses: actions/checkout@v4\n      - run: ${JSON.stringify(example.run)}\n`;
  const checks = await githubPermissionPreflight(async (repository, branch) => ({ repository, branch,
    actionsEnabled: true, complete: true, source: 'github:fixture', observedAt: Date.now(),
    workflows: [{ path: '.github/workflows/test.yml', content }] })).inspect({ subject, tools: [tool],
    grants: [createGrant({ subject, tool, resources: { repository: ['org/repo'], branch: ['main'], path: [example.path] } })],
    now: Date.now(), signal: new AbortController().signal });
  assert.equal(checks.find(item => item.id === 'github.workflow-execution')!.status, example.status);
});

for (const example of jobCases) test(`workflow provenance: ${example.name}`, async () => {
  const tool = defineTool({ name: 'write-script', operation: githubContents().write,
    credential: { provider: 'github', resource: 'org/repo', key: 'test', assignment: 'agent:test' } });
  const subject = 'agent:test';
  const checks = await githubPermissionPreflight(async (repository, branch) => ({ repository, branch,
    actionsEnabled: true, complete: true, source: 'github:fixture', observedAt: Date.now(),
    workflows: [{ path: '.github/workflows/test.yml', content: example.content }] })).inspect({ subject, tools: [tool],
    grants: [createGrant({ subject, tool, resources: { repository: ['org/repo'], branch: ['main'], path: ['scripts/build.sh'] } })],
    now: Date.now(), signal: new AbortController().signal });
  assert.equal(checks.find(item => item.id === 'github.workflow-execution')!.status, example.status);
});

/** The release workflow an agent must not be able to change: it publishes with a stored token and signs in to a cloud. */
const releaseWorkflow = `on: {push: {branches: [main]}}
jobs:
  publish:
    permissions: {contents: read, id-token: write}
    steps:
      - uses: actions/checkout@v4
      - uses: google-github-actions/auth@v2
        with:
          workload_identity_provider: projects/123456789/locations/global/workloadIdentityPools/github/providers/github
          service_account: deployer@acme-prod.iam.gserviceaccount.com
      - run: npm publish
        env:
          NODE_AUTH_TOKEN: \${{ secrets.NPM_TOKEN }}
`;
const checkWorkflow = 'on: pull_request\npermissions: {contents: read}\njobs:\n  test:\n    steps:\n      - uses: actions/checkout@v4\n      - run: scripts/check.sh\n';

async function releasePreflight(path: string[]) {
  const subject = 'agent:codex';
  const tool = defineTool({ name: 'writeRepository', operation: githubContents().write,
    credential: { provider: 'github', resource: 'acme/widgets', key: 'test', assignment: subject } });
  const session = createToolSession({ subject, tools: [tool],
    grants: [createGrant({ subject, tool, resources: { repository: ['acme/widgets'], branch: ['main'], path } })],
    context: { executionId: 'test', attemptId: 'test', inputDigest: 'sha256:test', deadlineMs: Date.now() + 30000, signal: new AbortController().signal },
    resolveCredential: async () => { throw Error('not used'); } });
  const report = await preflightTools(session, { record: false, signal: new AbortController().signal,
    inspectors: [githubPermissionPreflight(async (repository, branch) => ({ repository, branch, actionsEnabled: true, complete: true,
      source: 'github:fixture', observedAt: Date.now(), workflows: [{ path: '.github/workflows/release.yml', content: releaseWorkflow },
        { path: '.github/workflows/ci.yml', content: checkWorkflow }] }), { workflowIdentity: { gcp: async request => ({ identity: request.identity, trust: 'admits',
      potentialAuthority: [], declaredAuthority: [{ provider: 'gcp', operation: 'roles/run.admin', resources: { project: ['acme-prod'] } }],
      evidence: [{ source: 'gcp:fixture', resource: request.identity, observedAt: Date.now() }], limitations: [] }) } })] });
  return { session, report, check: report.checks.find(item => item.id === 'github.workflow-execution')! };
}
/** A graph by names, since node IDs only have to be unique. */
function steps(graph: NonNullable<PreflightCheck['graph']>, escalates: boolean) {
  const names = new Map(graph.nodes.map(node => [node.id, node.name]));
  return graph.edges.filter(edge => edge.escalates === escalates).map(edge => `${names.get(edge.from)} > ${names.get(edge.to)}`).sort();
}

test('a grant that can edit a privileged workflow is a finding, drawn from the agent to what the job reaches', async () => {
  const { session, report, check } = await releasePreflight(['README.md', '.github/workflows/release.yml', 'scripts/check.sh']);
  assert.equal(check.status, 'finding');
  assert.equal(check.severity, 'high');
  assert.equal(check.summary, 'Potential escalation: the agent can edit .github/workflows/release.yml, which defines the publish job and runs on push. ' +
    'That job reads secrets.NPM_TOKEN and requests deployer@acme-prod.iam.gserviceaccount.com. Triggers and protections still need verification.');
  assert.ok(check.limitations.some(item => item.includes('workflow write access')));
  assert.deepEqual(steps(check.graph!, true), ['release.yml > release.yml', 'agent:codex > contents.write', 'contents.write > release.yml',
    'deployer@acme-prod.iam.gserviceaccount.com > roles/run.admin', 'release.yml > NPM_TOKEN', 'release.yml > deployer@acme-prod.iam.gserviceaccount.com'].sort());
  assert.deepEqual(steps(check.graph!, false), ['check.sh > ci.yml', 'contents.write > README.md', 'contents.write > check.sh']);
  assert.deepEqual(check.graph!.nodes.filter(node => node.kind === 'workflow').map(node => node.detail), ['on: push · job publish', 'on: pull_request · job test']);
  assert.throws(() => admitToolSession(session, report), /PREFLIGHT_REQUIREMENT_UNMET/);
});

test('narrowing that grant to documentation cuts the path and admits the session', async () => {
  const { session, report, check } = await releasePreflight(['README.md']);
  assert.equal(check.status, 'clear');
  assert.deepEqual(steps(check.graph!, true), []);
  assert.deepEqual(steps(check.graph!, false), ['agent:codex > contents.write', 'contents.write > README.md']);
  assert.equal(admitToolSession(session, report), session);
});

test('a large grant keeps the escalating path and counts what the graph leaves out', async () => {
  const { check } = await releasePreflight([...Array.from({ length: 40 }, (_, index) => `docs/page-${index}.md`), '.github/workflows/release.yml']);
  assert.equal(check.status, 'finding');
  assert.equal(check.graph!.nodes.filter(node => node.kind === 'file').length, 16);
  assert.equal(check.graph!.omitted, 25);
  assert.ok(steps(check.graph!, true).includes('contents.write > release.yml'));
});

test('a graph that points at a missing node is not a valid result', async () => {
  const { session } = await releasePreflight(['README.md']);
  const graph = { nodes: [{ id: 'a', kind: 'agent' as const, name: 'agent' }], edges: [{ from: 'a', to: 'gone', escalates: false }] };
  const report = await preflightTools(session, { record: false, signal: new AbortController().signal, inspectors: [{ provider: 'github', checks: ['github.test'],
    inspect: async () => [{ id: 'github.test', provider: 'github', status: 'clear', severity: 'info', summary: 'Clear.', tools: [], path: [], graph,
      evidence: [{ source: 'github:fixture', resource: 'acme/widgets', observedAt: Date.now() }], limitations: [] }] }] });
  assert.equal(report.checks[0]!.status, 'unknown');
});
