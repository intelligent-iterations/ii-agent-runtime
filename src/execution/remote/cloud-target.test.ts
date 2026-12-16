import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { cloudTarget, type CloudHosting } from './cloud-target.js';
import { remoteOperations } from './remote-worker-protocol.js';
import type { RemoteSession } from './remote-command-session.js';
import type { ExecutionTarget } from '../execution-target.js';
import { declaration, infrastructures } from '../../../test/deployment/deployment-fixtures.js';

const resources = { image: 'example/worker@sha256:' + 'a'.repeat(64), cpu: 1, memoryMiB: 1024, timeoutSeconds: 60, configurationDigest: 'sha256:' + 'b'.repeat(64) };
for (const provider of Object.keys(infrastructures)) for (const isolationProvider of ['docker', 'openshell'] as const) test(`${provider}/${isolationProvider}: remote worker lifecycle uses the selected host and preserves cleanup history`, async () => {
  const root = mkdtempSync(join(tmpdir(), 'cloud-target-'));
  const calls: string[] = [];
  const steps: { type: string; data: Record<string, unknown> }[] = [];
  let directory = '', destroyed = false;
  const config = declaration(provider);
  const remote = recordingRemoteSession(calls);
  const target = cloudTarget({ hosting: { provider, infrastructure: config.infrastructure, providerConfiguration: config.providerConfiguration,
    executorImage: 'example/executor@sha256:' + 'c'.repeat(64), ssh: { user: 'operator', identityFile: '/private/key', knownHostsFile: '/private/hosts' } } as CloudHosting,
    isolation: isolationProvider, parent: root, executablePath: '/bin', environment: { AWS_ACCESS_KEY_ID: 'synthetic-provider-only' }, session: options => {
      assert.equal(options.address, '10.0.0.9'); assert.equal(options.isolation, isolationProvider); return remote;
    }, process: async request => {
      directory = request.cwd;
      const args = request.args;
      if (args.includes('plan')) { writeFileSync(join(directory, 'deployment.tfplan'), args.includes('-destroy') ? 'destroy' : 'apply'); }
      if (args.includes('apply') && readFileSync(join(directory, 'deployment.tfplan'), 'utf8') === 'destroy') destroyed = true;
      if (args.includes('show')) return JSON.stringify({ format_version: '1.0', values: { root_module: {} } });
      if (args.includes('output')) return JSON.stringify({ address: { value: '10.0.0.9' } });
      return '{}';
    },
  });
  try {
    const worker = await target.provision(resources, { deadlineMs: Date.now() + 30_000, signal: new AbortController().signal,
      record: { record: (source, type, data = {}) => { assert.equal(source, 'runtime'); steps.push({ type, data }); } } });
    const isolation = await worker.isolate();
    assert.equal(isolation.address, '127.0.0.1');
    assert.equal(await isolation.connect(12345), 'http://172.18.0.1:12345');
    assert.equal(await worker.run({ command: 'node', args: ['-v'], timeoutMs: 1000, maxOutputBytes: 1000 }), 'ran-on-cloud');
    await isolation.close(); await target.close(); await target.close();
    assert.equal(destroyed, true);
    assert.deepEqual(calls, ['provision', 'isolate', 'forward', 'connect', 'run', 'seal', 'close', 'transport-close']);
    assert.deepEqual(JSON.parse(readFileSync(join(directory, 'cleanup.json'), 'utf8')), { hostDestroyed: true, remoteCleanupConfirmed: true });
    assert.doesNotMatch(readFileSync(join(directory, 'main.tf.json'), 'utf8'), /synthetic-provider-only/);
    assertDeploymentSteps(steps, provider, isolationProvider);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

/** The steps a run's journal gets for its host, in order, with what each one established. */
function assertDeploymentSteps(steps: { type: string; data: Record<string, unknown> }[], provider: string, isolation: string): void {
  assert.deepEqual(steps.map(step => step.type), ['deployment.target', 'deployment.validated', 'deployment.compiled', 'deployment.plan.started', 'deployment.plan.completed',
    'deployment.host.started', 'deployment.host.completed', 'deployment.worker.started', 'deployment.worker.completed', 'deployment.isolated',
    'agent.started', 'agent.completed', 'deployment.teardown.started', 'deployment.teardown.completed']);
  const step = (type: string) => steps.find(candidate => candidate.type === `deployment.${type}`)!.data;
  assert.equal(step('validated').configurationDigest, resources.configurationDigest);
  assert.equal(step('compiled').files, 'cloud-init.yaml, main.tf.json');
  assert.match(String(step('plan.completed').planDigest), /^[a-f0-9]{64}$/);
  assert.equal(step('host.completed').provider, provider);
  assert.equal(step('host.completed').location, ({ aws: 'us-east-1', azure: 'eastus', gcp: 'us-central1', oci: 'us-ashburn-1', digitalocean: 'nyc3', hetzner: 'nbg1' } as Record<string, string>)[provider]);
  assert.deepEqual({ ...step('worker.completed'), durationMs: 0 }, { isolation, cpu: 1, memoryMiB: 1024, timeoutSeconds: 60, durationMs: 0 });
  assert.doesNotMatch(JSON.stringify(steps), /synthetic-provider-only|private/);
}

function recordingRemoteSession(calls: string[]): RemoteSession {
  return {
    async request<T>(operation: string, value: any): Promise<T> {
      calls.push(operation);
      if (operation === 'provision') { assert.deepEqual(value, resources); return { workspace: '/workspace' } as T; }
      if (operation === 'isolate') return { address: '172.18.0.1' } as T;
      if (operation === 'run') { assert.equal(value.command, 'node'); return 'ran-on-cloud' as T; }
      return undefined as T;
    },
    async forward(address, port) { assert.equal(address, '172.18.0.1'); assert.equal(port, 12345); calls.push('forward'); },
    async close() { calls.push('transport-close'); },
  };
}

test('remote operations expose worker primitives and refuse requests to interpret application events', async () => {
  let stopped = 0;
  const target: ExecutionTarget = { async provision() { return { workspace: '/workspace', run: async input => {
    assert.equal(input.input?.toString(), 'stdin'); return 'result';
  }, load: async () => {}, setup: async () => ({ exitCode: 0, seconds: 1, timedOut: false }),
  isolate: async () => ({ address: '172.18.0.1', connect: async () => {}, close: async () => {} }) }; }, async close() { stopped++; } };
  const remote = remoteOperations(target);
  assert.equal((await remote.handle({ id: 1, operation: 'webhook', value: {} })).ok, false);
  assert.equal((await remote.handle({ id: 2, operation: 'provision', value: resources })).ok, true);
  assert.deepEqual(await remote.handle({ id: 3, operation: 'run', value: { command: 'node', args: [], inputBase64: Buffer.from('stdin').toString('base64') } }), { id: 3, ok: true, value: 'result' });
  assert.equal((await remote.handle({ id: 4, operation: 'provision', value: resources })).ok, false);
  await remote.close(); await remote.close(); assert.equal(stopped, 1);
  assert.equal((await remote.handle({ id: 5, operation: 'run', value: {} })).ok, false);
});

test('a step that fails is recorded as failed without quoting the provider, and the host is still torn down', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cloud-target-failure-'));
  const config = declaration('aws');
  const steps: string[] = [];
  let directory = '';
  const target = cloudTarget({ hosting: { provider: 'aws', infrastructure: config.infrastructure, providerConfiguration: config.providerConfiguration,
    executorImage: 'example/executor@sha256:' + 'c'.repeat(64), ssh: { user: 'operator', identityFile: '/private/key', knownHostsFile: '/private/hosts' } } as CloudHosting,
    isolation: 'docker', parent: root, executablePath: '/bin', environment: {}, process: async ({ cwd, args }) => {
      directory = cwd;
      const destroying = () => readFileSync(join(directory, 'deployment.tfplan'), 'utf8') === 'destroy';
      if (args.includes('plan')) writeFileSync(join(directory, 'deployment.tfplan'), args.includes('-destroy') ? 'destroy' : 'apply');
      if (args.includes('apply') && !destroying()) throw Error('InsufficientInstanceCapacity for account 123456789012');
      if (args.includes('show')) return JSON.stringify({ format_version: '1.0', values: { root_module: {} } });
      return '{}';
    } });
  try {
    await assert.rejects(target.provision(resources, { deadlineMs: Date.now() + 30_000, signal: new AbortController().signal,
      record: { record: (source, type, data) => steps.push(`${source} ${type} ${JSON.stringify(data)}`) } }));
    await target.close();
    assert.deepEqual(steps.map(step => step.split(' ')[1]).slice(-4), ['deployment.host.started', 'deployment.host.failed',
      'deployment.teardown.started', 'deployment.teardown.completed']);
    assert.doesNotMatch(steps.join(), /InsufficientInstanceCapacity|123456789012/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

const failingRecorders = { throws: () => { throw Error('disk full'); }, rejects: async () => { throw Error('connection closed'); } };
for (const [failure, record] of Object.entries(failingRecorders)) test(`an application's recorder that ${failure} never stops the host from being torn down`, async () => {
  const root = mkdtempSync(join(tmpdir(), 'cloud-target-recorder-'));
  const config = declaration('aws');
  let destroyed = 0;
  const target = cloudTarget({ hosting: { provider: 'aws', infrastructure: config.infrastructure, providerConfiguration: config.providerConfiguration,
    executorImage: 'example/executor@sha256:' + 'c'.repeat(64), ssh: { user: 'operator', identityFile: '/private/key', knownHostsFile: '/private/hosts' } } as CloudHosting,
    isolation: 'docker', parent: root, executablePath: '/bin', environment: {}, session: () => recordingRemoteSession([]), process: async ({ cwd, args }) => {
      const plan = join(cwd, 'deployment.tfplan');
      if (args.includes('plan')) writeFileSync(plan, args.includes('-destroy') ? 'destroy' : 'apply');
      if (args.includes('apply') && readFileSync(plan, 'utf8') === 'destroy') destroyed++;
      if (args.includes('show')) return JSON.stringify({ format_version: '1.0', values: { root_module: {} } });
      return args.includes('output') ? JSON.stringify({ address: { value: '10.0.0.9' } }) : '{}';
    } });
  try {
    await target.provision(resources, { deadlineMs: Date.now() + 30_000, signal: new AbortController().signal, record: { record } });
    await target.close();
    assert.equal(destroyed, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
