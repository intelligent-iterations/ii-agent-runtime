import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { openWorkerStdioEndpoint } from './stdio-endpoint.js';
import { openTrustedProcess } from './host-process/trusted-process-session.js';
import { runTrustedProcess } from './host-process/trusted-process.js';
import type { WorkerSessionCommand } from './execution-target.js';

function temporary(testContext: { after(cleanup: () => void): void }) {
  const socketParentDirectory = mkdtempSync(join(realpathSync('/tmp'), 'ar-stdio-'));
  const owner = randomUUID();
  writeFileSync(join(socketParentDirectory, '.owner'), owner, { flag: 'wx' });
  testContext.after(() => { assert.equal(readFileSync(join(socketParentDirectory, '.owner'), 'utf8'), owner); rmSync(socketParentDirectory, { recursive: true }); });
  return socketParentDirectory;
}
const request: WorkerSessionCommand = { command: process.execPath, args: ['-e', 'process.stdin.pipe(process.stdout)'],
  timeoutMs: 15000, maxInputBytes: 4096, maxOutputBytes: 4096 };

test('long-run endpoint budgets reach a real worker session without resetting the deadline', async testContext => {
  const socketParentDirectory = temporary(testContext);
  for (const timeoutMs of [5400000, 7200000]) {
    let observed = 0;
    const endpoint = await openWorkerStdioEndpoint({ open: command => {
      observed = command.timeoutMs;
      return openTrustedProcess({ ...command, cwd: socketParentDirectory, env: {} });
    } }, { ...request, timeoutMs }, { parent: socketParentDirectory });
    try {
      const output = await runTrustedProcess({ command: endpoint.command, args: endpoint.args,
        input: 'bounded', cwd: socketParentDirectory, env: {}, timeoutMs: 3000, maxOutputBytes: 4096 });
      assert.equal(output, 'bounded');
      assert.deepEqual(await endpoint.completion, { exitCode: 0 });
      assert.ok(observed > 3600000 && observed <= timeoutMs);
    } finally { await endpoint.close(); }
  }
  await assert.rejects(openWorkerStdioEndpoint({ open: () => assert.fail('must not launch') },
    { ...request, timeoutMs: 7200001 }, { parent: socketParentDirectory }), /Invalid endpoint deadline/);
  assert.deepEqual(readdirSync(socketParentDirectory), ['.owner']);
});

test('private endpoint connects a real stdio client to worker transport and removes owned socket state', async testContext => {
  const socketParentDirectory = temporary(testContext);
  let opens = 0;
  const endpoint = await openWorkerStdioEndpoint({ open: command => {
    opens++;
    return openTrustedProcess({ ...command, cwd: socketParentDirectory, env: {} });
  } }, request, { parent: socketParentDirectory });
  try {
    const socket = endpoint.args.at(-1)!;
    assert.equal(statSync(socket).mode & 0o777, 0o600);
    assert.equal(statSync(join(socket, '..')).mode & 0o777, 0o700);
    const output = await runTrustedProcess({ command: endpoint.command, args: endpoint.args,
      input: 'protocol-roundtrip', cwd: socketParentDirectory, env: {}, timeoutMs: 3000, maxOutputBytes: 4096 });
    assert.deepEqual(await endpoint.completion, { exitCode: 0 });
    assert.equal(output, 'protocol-roundtrip');
    assert.equal(opens, 1);
    // A second caller cannot start another executor with the same endpoint.
    await runTrustedProcess({ command: endpoint.command, args: endpoint.args,
      input: 'second', cwd: socketParentDirectory, env: {}, timeoutMs: 1000, maxOutputBytes: 4096 }).catch(() => 'rejected');
    assert.equal(opens, 1);
  } finally { await endpoint.close(); }
  assert.deepEqual(readdirSync(socketParentDirectory), ['.owner']);
});

test('unsupported duplex execution fails before allocating a listener', async testContext => {
  const socketParentDirectory = temporary(testContext);
  await assert.rejects(openWorkerStdioEndpoint({}, request, { parent: socketParentDirectory }), /duplex-command-unavailable/);
  assert.deepEqual(readdirSync(socketParentDirectory), ['.owner']);
});

test('an unused endpoint expires and can be cleaned without launching a worker', async testContext => {
  const socketParentDirectory = temporary(testContext);
  const endpoint = await openWorkerStdioEndpoint({ open: () => { throw Error('must not launch'); } }, { ...request, timeoutMs: 30 }, { parent: socketParentDirectory });
  await assert.rejects(endpoint.completion, /expired/);
  await endpoint.close();
  await endpoint.close();
  assert.deepEqual(readdirSync(socketParentDirectory), ['.owner']);
});
