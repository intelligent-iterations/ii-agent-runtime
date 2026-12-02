import { workerResources } from '../worker-resources.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stringify } from 'yaml';
import { openshellTarget } from './openshell-target.js';
import { openshellPolicy, verifyOpenShellPolicy } from './openshell-policy.js';
import type { ProcessRequest } from '../host-process/trusted-process.js';
import { compileConfiguration } from '../../configuration/runtime-configuration.js';
import { fixture } from '../../../test/runtime-fixture.js';

const configuration = () => compileConfiguration({ ...fixture(), environment: { ...fixture().environment, provider: 'openshell' } });

test('OpenShell policy admits exactly one enforced HTTP endpoint and refuses extra authority', () => {
  const { network_policies: _empty, ...sealed } = openshellPolicy();
  verifyOpenShellPolicy(stringify(sealed), openshellPolicy());
  const policy = openshellPolicy('10.0.0.2', 23456);
  verifyOpenShellPolicy(stringify(policy), policy);
  for (const change of [
    { ...policy, landlock: { compatibility: 'best_effort' } },
    { ...policy, process: { run_as_user: '0', run_as_group: '0' } },
    { ...policy, network_policies: { ...policy.network_policies, extra: { endpoints: [{ host: 'example.com', port: 443 }] } } },
    { ...policy, filesystem_policy: { ...policy.filesystem_policy, read_write: ['/'] } },
  ]) assert.throws(() => verifyOpenShellPolicy(stringify(change), policy), /differs/);
  const audit = structuredClone(policy);
  audit.network_policies.runtime_gateway!.endpoints[0]!.enforcement = 'audit';
  assert.throws(() => verifyOpenShellPolicy(stringify(audit), policy), /differs/);
  assert.throws(() => verifyOpenShellPolicy('version: 1\nversion: 2', policy), /Invalid/);
  assert.throws(() => openshellPolicy('127.0.0.1', 0), /Invalid/);
});

test('OpenShell lifecycle seals, connects only to the gateway, preserves bounded stdin, and confirms asynchronous cleanup', async testContext => {
  const parentDirectory = realpathSync(mkdtempSync(join(tmpdir(), 'openshell-test-')));
  testContext.after(() => rmSync(parentDirectory, { recursive: true, force: true }));
  const simulator = recordingOpenShell();
  const target = openshellTarget({
    parent: parentDirectory, executablePath: '/trusted/bin', host: { gatewayAddress: '10.0.0.2', configDirectory: '/trusted/config' },
    wait: async () => {}, process: simulator.process,
  });
  const worker = await target.provision(workerResources(configuration()));
  const isolation = await worker.isolate();
  await isolation.connect(23456);
  assert.deepEqual(simulator.policy(), openshellPolicy('10.0.0.2', 23456));
  await assertBoundedWorkerCommand(worker, simulator.calls);
  await isolation.close();
  assert.deepEqual(simulator.policy(), openshellPolicy());
  await target.close();
  assert.equal(simulator.listReads(), 2);
  assert.deepEqual(readdirSync(parentDirectory), []);
});

async function assertBoundedWorkerCommand(worker: Awaited<ReturnType<ReturnType<typeof openshellTarget>['provision']>>, calls: ProcessRequest[]): Promise<void> {
  const controller = new AbortController();
  assert.equal(await worker.run({ command: 'node', args: ['-e', 'code'], input: 'synthetic-per-run-token', timeoutMs: 4321, maxOutputBytes: 1234, signal: controller.signal }), 'command output');
  const execution = calls.find(call => call.args[1] === 'exec')!;
  assert.equal(execution.signal?.aborted, false);
  controller.abort();
  assert.equal(execution.signal?.aborted, true);
  assert.equal(execution.timeoutMs, 4321);
  assert.equal(execution.maxOutputBytes, 1234);
}

function recordingOpenShell() {
  const calls: ProcessRequest[] = [];
  let name = '', policy = openshellPolicy(), listReads = 0;
  return {
    calls, policy: () => policy, listReads: () => listReads,
    async process(request: ProcessRequest) {
      calls.push(request);
      assert.equal(request.env.OPENSHELL_TELEMETRY_ENABLED, 'false');
      assert.ok(!JSON.stringify(request.env).includes('synthetic-per-run-token'));
      const args = request.args;
      if (args[0] === '--version') return 'openshell 0.1.2\n';
      if (args[0] === 'policy') {
        policy = JSON.parse(JSON.stringify((await import('yaml')).parse(readFileSync(args[args.indexOf('--policy') + 1]!, 'utf8'))));
        return '';
      }
      if (args.includes('--policy-only')) return stringify(policy);
      switch (args[1]) {
        case 'create':
          name = args[args.indexOf('--name') + 1]!;
          assertOpenShellCreation(args, name);
          return '{}';
        case 'list': return JSON.stringify({ sandboxes: ++listReads === 1 ? [{ name }] : [], next_page_token: '' });
        case 'exec': return executeRecordedCommand(request);
        default: return openShellStatus(args, name) ?? '';
      }
    },
  };
}

function assertOpenShellCreation(args: string[], name: string): void {
  assert.equal(name.length, 19);
  assert.ok(args.includes('--no-auto-providers'));
  assert.equal(args[args.indexOf('--approval-mode') + 1], 'manual');
  assert.ok(!args.includes('--provider'));
}

function executeRecordedCommand(request: ProcessRequest): string {
  assert.ok(request.args.includes('--no-login-shell'));
  assert.ok(request.args.includes('--no-tty'));
  assert.equal(request.input, 'synthetic-per-run-token');
  assert.ok(!request.args.includes('synthetic-per-run-token'));
  return 'command output';
}

function openShellStatus(args: string[], name: string): string | undefined {
  switch (args[0]) {
    case '--version': return 'openshell 0.1.2';
    case 'status': return JSON.stringify({ status: 'connected', version: '0.1.2' });
    case 'settings': return JSON.stringify({ sandbox: name, settings: { agent_policy_proposals_enabled: { value: 'false', scope: 'global' } } });
  }
  if (args[1] === 'get') return JSON.stringify({ name, phase: 'Ready', current_policy_version: 1, configuration_admission: { state: 'accepted', policy_version: 1 } });
}

test('OpenShell refuses unavailable and mismatched versions before creating any sandbox', async testContext => {
  const parentDirectory = realpathSync(mkdtempSync(join(tmpdir(), 'openshell-version-')));
  testContext.after(() => rmSync(parentDirectory, { recursive: true, force: true }));
  for (const version of ['openshell 0.1.1', 'openshell 0.1.20', 'missing']) {
    const calls: string[][] = [];
    const target = openshellTarget({ parent: parentDirectory, executablePath: '/trusted/bin', host: { gatewayAddress: '10.0.0.2' }, process: async request => {
      calls.push(request.args);
      if (version === 'missing') throw Error('unavailable');
      return version;
    } });
    await assert.rejects(target.provision(workerResources(configuration())), /OpenShell.*(version mismatch|unavailable)/);
    await target.close();
    assert.deepEqual(calls, [['--version']]);
  }
});

test('OpenShell cleans up an uncertain create and never treats a failed cleanup read as proof', async testContext => {
  const parentDirectory = realpathSync(mkdtempSync(join(tmpdir(), 'openshell-cleanup-')));
  testContext.after(() => rmSync(parentDirectory, { recursive: true, force: true }));
  let deleted = false, creates = 0, name = '';
  const target = openshellTarget({ parent: parentDirectory, executablePath: '/trusted/bin', host: { gatewayAddress: '10.0.0.2' }, process: async request => {
    const args = request.args;
    if (args[0] === '--version') return 'openshell 0.1.2';
    if (args[0] === 'status') return JSON.stringify({ status: 'connected', version: '0.1.2' });
    if (args[1] === 'create') { creates++; name = args[args.indexOf('--name') + 1]!; throw Error('Lost create response'); }
    if (args[1] === 'delete') { deleted = true; return ''; }
    if (args[1] === 'list') { if (!deleted) return JSON.stringify({ sandboxes: [{ name }] }); throw Error('Gateway unavailable'); }
    throw Error('Unexpected command');
  } });
  await assert.rejects(target.provision(workerResources(configuration())), /Lost create response/);
  // An uncertain attempt is still consumed: only the caller can start a new Run.
  await assert.rejects(target.provision(workerResources(configuration())), /session already used/);
  assert.equal(creates, 1, 'never automatically restart or replace the sandbox');
  await assert.rejects(target.close(), /Gateway unavailable/);
  assert.equal(deleted, true);
  assert.equal(readdirSync(parentDirectory).length, 1, 'retain ownership evidence when cleanup is not confirmed');
});


test('OpenShell refuses missing, nonnumeric or invalid activation versions', async testContext => {
  const parentDirectory = realpathSync(mkdtempSync(join(tmpdir(), 'openshell-activation-')));
  testContext.after(() => rmSync(parentDirectory, { recursive: true, force: true }));
  for (const [active, admitted] of [[undefined, undefined], [0, 0], ['1', '1'], [-1, -1], [1.5, 1.5], [NaN, NaN]]) {
    let name = '';
    const target = openshellTarget({ parent: parentDirectory, executablePath: '/trusted/bin', host: { gatewayAddress: '10.0.0.2' }, process: async request => {
      const args = request.args;
      if (args[0] === '--version') return 'openshell 0.1.2';
      if (args[0] === 'status') return JSON.stringify({ status: 'connected', version: '0.1.2' });
      if (args[1] === 'create') { name = args[args.indexOf('--name') + 1]!; return '{}'; }
      if (args[0] === 'settings') return JSON.stringify({ sandbox: name, settings: { agent_policy_proposals_enabled: { value: 'false', scope: 'global' } } });
      if (args.includes('--policy-only')) return stringify(openshellPolicy());
      if (args[1] === 'get') return JSON.stringify({ name, phase: 'Ready', current_policy_version: active, configuration_admission: { state: 'accepted', policy_version: admitted } });
      if (args[1] === 'delete') return '';
      if (args[1] === 'list') return JSON.stringify({ sandboxes: [], next_page_token: '' });
      throw Error('Unexpected command');
    } });
    await assert.rejects(target.provision(workerResources(configuration())), /activation versions are invalid/);
    await target.close();
  }
});

test('OpenShell confirms deletion after a lost delete response and rejects commands after close', async testContext => {
  const parentDirectory = realpathSync(mkdtempSync(join(tmpdir(), 'openshell-lost-delete-')));
  testContext.after(() => rmSync(parentDirectory, { recursive: true, force: true }));
  let name = '', deleted = false, deleteCalls = 0;
  const target = openshellTarget({ parent: parentDirectory, executablePath: '/trusted/bin', host: { gatewayAddress: '10.0.0.2' }, process: async request => {
    const args = request.args;
    if (args[0] === '--version') return 'openshell 0.1.2';
    if (args[0] === 'status') return JSON.stringify({ status: 'connected', version: '0.1.2' });
    if (args[1] === 'create') { name = args[args.indexOf('--name') + 1]!; return '{}'; }
    if (args[0] === 'settings') return JSON.stringify({ sandbox: name, settings: { agent_policy_proposals_enabled: { value: 'false', scope: 'global' } } });
    if (args.includes('--policy-only')) return stringify(openshellPolicy());
    if (args[1] === 'get') return JSON.stringify({ name, phase: 'Ready', current_policy_version: 1, configuration_admission: { state: 'accepted', policy_version: 1 } });
    if (args[1] === 'list') return JSON.stringify({ sandboxes: deleted ? [] : [{ name }] });
    if (args[1] === 'delete') { deleted = true; deleteCalls++; throw Error('Lost delete response'); }
    throw Error('Unexpected command');
  } });
  const worker = await target.provision(workerResources(configuration()));
  await Promise.all([target.close(), target.close()]);
  await target.close();
  assert.equal(deleteCalls, 1);
  await assert.rejects(worker.run({ command: 'node', args: [], timeoutMs: 1000, maxOutputBytes: 1000 }), /lifecycle state/);
  await assert.rejects(worker.load('/tmp'), /lifecycle state/);
  await assert.rejects(worker.isolate(), /lifecycle state/);
  assert.deepEqual(readdirSync(parentDirectory), []);
});

test('OpenShell rejects transitions during a live command and close cancels the command before deleting', async testContext => {
  const parentDirectory = realpathSync(mkdtempSync(join(tmpdir(), 'openshell-cancel-')));
  testContext.after(() => rmSync(parentDirectory, { recursive: true, force: true }));
  let name = '', deleted = false, canceled = false;
  const target = openshellTarget({ parent: parentDirectory, executablePath: '/trusted/bin', host: { gatewayAddress: '10.0.0.2' }, process: async request => {
    const args = request.args;
    if (args.includes('--policy-only')) return stringify(openshellPolicy());
    switch (args[1]) {
      case 'create': name = args[args.indexOf('--name') + 1]!; return '{}';
      case 'list': return JSON.stringify({ sandboxes: deleted ? [] : [{ name }] });
      case 'delete': assert.equal(canceled, true); deleted = true; return '';
      case 'exec': return new Promise((_resolve, reject) => request.signal!.addEventListener('abort', () => {
        canceled = true;
        reject(Error('canceled'));
      }, { once: true }));
    }
    const status = openShellStatus(args, name);
    if (status !== undefined) return status;
    throw Error('Unexpected command');
  } });
  const worker = await target.provision(workerResources(configuration()));
  const command = worker.run({ command: 'node', args: [], timeoutMs: 30000, maxOutputBytes: 1000 });
  const rejected = assert.rejects(command, /canceled/);
  await assert.rejects(worker.isolate(), /commands are still running/);
  await target.close();
  await rejected;
  assert.equal(deleted, true);
});
