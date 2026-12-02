import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { dockerDiskWorkspace } from './docker-disk-workspace.js';
import type { ProcessRequest } from '../host-process/trusted-process.js';

function fixture(testContext: TestContext, fault = '') {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'runtime-disk-'))), marker = randomUUID();
  writeFileSync(join(directory, '.owner'), marker);
  testContext.after(() => { assert.equal(readFileSync(join(directory, '.owner'), 'utf8'), marker); rmSync(directory, { recursive: true }); });
  const owner = 'a'.repeat(32), volume = `agent-runtime-disk-${owner}`;
  let present = false;
  const calls: Array<{ request: ProcessRequest; cleanup: boolean }> = [];
  const options = { owner, directory, image: 'example/helper@sha256:' + 'b'.repeat(64), diskGiB: 40, environment: { PATH: '/trusted' },
    execute: async (request: ProcessRequest, cleanup: boolean) => {
      calls.push({ request, cleanup });
      if (request.command !== 'tofu') return simulateDockerVolume(request.args, { volume, owner, present, fault });
      switch (request.args[0]) {
        case 'apply':
          present = true;
          if (fault === 'apply') throw Error('lost-apply');
          break;
        case 'output':
          return JSON.stringify({ volume_name: { value: volume } });
        case 'destroy':
          present = false;
          break;
      }
      return '';
    },
  };
  return { directory, options, calls };
}

function simulateDockerVolume(args: ProcessRequest['args'], { owner, volume, present, fault }: {
  owner: string; volume: string; present: boolean; fault: string;
}): string {
  const [operation, target] = args;
  if (operation === 'volume') {
    if (target === 'inspect') {
      return JSON.stringify([{ Name: volume, Driver: 'local', Labels: { 'agent-runtime.owner': fault === 'ownership' ? 'another' : owner } }]);
    }
    if (target === 'ls') return present ? volume : '';
  }
  if (operation === 'run' && args.at(-3) === 'create') {
    if (fault === 'helper') throw Error('lost-helper');
    return JSON.stringify({ device: '/dev/loop7', sizeBytes: 40 * 1073741824 });
  }
  return '';
}

test('disk workspace is explicitly bounded and owned; cleanup detaches before removing its backing volume', async testContext => {
  const { directory, options, calls } = fixture(testContext), workspace = dockerDiskWorkspace(options);
  assert.deepEqual(await workspace.create(), { device: '/dev/loop7', sizeBytes: 40 * 1073741824 });
  for (const file of ['main.tf', '.terraform.lock.hcl']) assert.equal(statSync(join(directory, 'disk', file)).mode & 0o777, 0o600);
  await workspace.close(); await workspace.close();
  assert.deepEqual(readdirSync(directory), ['.owner']);
  const helpers = calls.filter(call => call.request.args[0] === 'run');
  assert.equal(helpers.length, 2);
  assert.ok(!helpers[0]!.request.args.includes('--privileged'));
  assert.ok(!helpers[0]!.request.args.includes('/var/run/docker.sock'));
  assert.ok(helpers[0]!.request.args.includes('SYS_ADMIN'));
  const remove = calls.findIndex(call => call.request.args.at(-3) === 'remove');
  const destroy = calls.findIndex(call => call.request.command === 'tofu' && call.request.args[0] === 'destroy');
  assert.ok(remove >= 0 && destroy > remove);
  assert.ok(calls.slice(remove).every(call => call.cleanup));
});

test('a lost volume apply or helper reply still reconciles the exact owned backing filesystem', async testContext => {
  for (const fault of ['apply', 'helper']) {
    const { directory, options, calls } = fixture(testContext, fault), workspace = dockerDiskWorkspace(options);
    await assert.rejects(workspace.create(), /lost-/);
    await workspace.close();
    assert.ok(calls.some(call => call.request.args.at(-3) === 'remove' && call.cleanup));
    assert.deepEqual(readdirSync(directory), ['.owner']);
  }
});

test('changed volume ownership is preserved without detaching or destroying it', async testContext => {
  const { options, calls } = fixture(testContext, 'ownership'), workspace = dockerDiskWorkspace(options);
  await assert.rejects(workspace.create(), /ownership changed/);
  await assert.rejects(workspace.close(), /ownership changed/);
  assert.equal(calls.some(call => call.request.args.at(-3) === 'remove' || call.request.args[0] === 'destroy'), false);
});

test('disk helper rejects mutable images and invalid sizes before effects', testContext => {
  const { options } = fixture(testContext);
  for (const value of [0, 81, 1.5]) assert.throws(() => dockerDiskWorkspace({ ...options, diskGiB: value }));
  assert.throws(() => dockerDiskWorkspace({ ...options, image: 'example/helper:latest' }));
});
