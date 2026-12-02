import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import type { ExecutionTarget, Worker } from '@intelligent-iterations/ii-agent-runtime/pipeline';
import { quickstartRuntime } from './runtime.js';
import { runQuickstart } from './worker-run.js';

const execute = promisify(execFile);

/**
 * Stands in for the Docker target only. The gateway, grant and agent script are the real ones;
 * the "worker" is a local directory and the agent runs as a local Node process.
 */
function interceptedDockerTarget(events: string[]): ExecutionTarget {
  const workspace = mkdtempSync(join(tmpdir(), 'quickstart-fake-worker-'));
  const worker: Worker = {
    workspace,
    load: async directory => { cpSync(directory, join(workspace, 'repository'), { recursive: true }); events.push('load'); },
    setup: async () => ({ exitCode: 0, seconds: 0, timedOut: false }),
    isolate: async () => { events.push('isolate'); return { address: '127.0.0.1', connect: async () => { events.push('connect'); }, close: async () => { events.push('close isolation'); } }; },
    run: async command => {
      const args = command.args.map(arg => arg.replace('/workspace/repository', join(workspace, 'repository')));
      const child = execute(command.command, args, { encoding: 'utf8' });
      child.child.stdin!.end(command.input);
      return (await child).stdout;
    },
  };
  return {
    provision: async () => { events.push('provision'); return worker; },
    close: async () => { rmSync(workspace, { recursive: true, force: true }); events.push('close target'); },
  };
}

test('runs the agent through the gateway and confirms cleanup', async () => {
  const events: string[] = [];
  const lines: string[] = [];
  // The direct-network probe points at a closed local port, so the test never depends on the internet.
  const runtime = { ...quickstartRuntime, agent: { ...quickstartRuntime.agent, networkProbe: 'http://127.0.0.1:9' } };
  await runQuickstart({ runtime, report: line => lines.push(line), createTarget: () => interceptedDockerTarget(events) });
  const output = lines.join('\n');
  assert.match(output, /agent: read welcome\.txt: allowed \(HTTP 200\) "Hello from the host\."/);
  assert.match(output, /agent: read private-notes\.txt: refused \(HTTP 403\)\n/);
  assert.match(output, /agent: open http:\/\/127\.0\.0\.1:9 directly: blocked \(/);
  assert.match(output, /The gateway handled 2 requests\./);
  assert.match(output, /Cleaned up the worker, its isolation, the gateway, and temporary files\./);
  assert.deepEqual(events, ['provision', 'load', 'isolate', 'connect', 'close isolation', 'close target']);
});

test('cleans up and fails when the agent command fails', async () => {
  const events: string[] = [];
  const runtime = { ...quickstartRuntime, agent: { ...quickstartRuntime.agent, args: ['/workspace/repository/missing.mjs'] } };
  await assert.rejects(runQuickstart({ runtime, report: () => {}, createTarget: () => interceptedDockerTarget(events) }));
  assert.deepEqual(events.slice(-2), ['close isolation', 'close target']);
});
