import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import type { ExecutionTarget, Worker } from '@intelligent-iterations/ii-agent-runtime/pipeline';
import { runTelemetry, withRunTelemetry } from '@intelligent-iterations/ii-agent-runtime/runtime';
import { listRunHistory, readRunHistory } from '@intelligent-iterations/ii-agent-runtime/telemetry';
import { quickstartRuntime, type QuickstartRuntime } from './runtime.js';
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
  assert.deepEqual(lines, [
    [
      '  ✓ read welcome.txt          allowed   "Hello from the host."',
      '  ✗ read private-notes.txt    refused   not in the grant',
      '  ✗ open http://127.0.0.1:9   blocked   the worker has no route to the internet',
    ].join('\n'),
    '',
    'Cleaned up the worker and everything it used.',
  ]);
  assert.deepEqual(events, ['provision', 'load', 'isolate', 'connect', 'close isolation', 'close target']);
});

test('an outcome that was not expected is reported in plain words, fails the run, and still cleans up', async () => {
  const events: string[] = [];
  const lines: string[] = [];
  // Granting private-notes.txt makes the read that should be refused succeed; a reachable probe shows an open network.
  const reachable = createServer((_request, response) => response.end('open'));
  await once(reachable.listen(0, '127.0.0.1'), 'listening');
  const probe = `http://127.0.0.1:${(reachable.address() as AddressInfo).port}`;
  const runtime = { ...quickstartRuntime, tool: { ...quickstartRuntime.tool, grantedPaths: ['welcome.txt', 'private-notes.txt'] },
    agent: { ...quickstartRuntime.agent, networkProbe: probe } };
  try {
    await assert.rejects(runQuickstart({ runtime, report: line => lines.push(line), createTarget: () => interceptedDockerTarget(events) }),
      /The run did not go as expected: see the lines marked !/);
  } finally { reachable.close(); }
  assert.match(lines[0]!, /^  ! read private-notes\.txt +allowed {3}but it should have been refused \(HTTP 200\)$/m);
  assert.match(lines[0]!, /^  ! open http:\/\/127\.0\.0\.1:\d+ +reached {3}the worker is not isolated \(HTTP 200\)$/m);
  assert.equal(lines.at(-1), 'Cleaned up the worker and everything it used.');
  assert.deepEqual(events.slice(-2), ['close isolation', 'close target']);
});

test('cleans up and fails when the agent command fails', async () => {
  const events: string[] = [];
  const runtime = { ...quickstartRuntime, agent: { ...quickstartRuntime.agent, args: ['/workspace/repository/missing.mjs'] } };
  await assert.rejects(runQuickstart({ runtime, report: () => {}, createTarget: () => interceptedDockerTarget(events) }));
  assert.deepEqual(events.slice(-2), ['close isolation', 'close target']);
});

/** Runs the quickstart as cli.ts does, with its journal in a temporary run history, and returns the one run recorded there. */
async function recordedRun(runtime: QuickstartRuntime) {
  const history = mkdtempSync(join(tmpdir(), 'quickstart-history-'));
  try {
    await withRunTelemetry(runTelemetry({ history }), { runtime: runtime.name, worker: runtime.worker, configuration: runtime },
      observation => runQuickstart({ runtime, report: () => {}, createTarget: () => interceptedDockerTarget([]), observation })).catch(() => {});
    const { runs } = listRunHistory(history);
    assert.equal(runs.length, 1);
    return readRunHistory(runs[0]!.runId, history)!;
  } finally { rmSync(history, { recursive: true, force: true }); }
}

// The target is a stand-in here; the runtime's own targets also record where the worker ran and each deployment step.
test('records the run in a journal: worker, admission, each tool call and its verdict, the probe and cleanup', async () => {
  const runtime = { ...quickstartRuntime, agent: { ...quickstartRuntime.agent, networkProbe: 'http://127.0.0.1:9' } };
  const { run, events } = await recordedRun(runtime);
  assert.equal(run.status, 'succeeded');
  assert.deepEqual(run.worker, quickstartRuntime.worker);
  assert.equal(run.harness, undefined, 'the stand-in agent is not a model harness');
  assert.deepEqual(events.map(({ source, type }) => `${source}:${type}`), [
    'supervisor:worker.provisioned', 'supervisor:worker.isolated',
    'runtime:preflight.completed', 'runtime:tools.admitted', 'supervisor:agent.started',
    'gateway:tool.started', 'gateway:tool.completed', 'gateway:tool.started', 'gateway:tool.completed',
    'supervisor:agent.completed', 'agent:worker.network.blocked', 'supervisor:cleanup.completed', 'gateway:gateway.usage',
  ]);
  const data = (type: string) => events.filter(event => event.type === type).map(event => event.data);
  assert.deepEqual(data('tools.admitted')[0]!.requiredChecks, ['host-files.granted-paths', 'host-files.secret-names']);
  assert.deepEqual(data('tool.completed').map(({ tool, path, verdict, status }) => ({ tool, path, verdict, status })), [
    { tool: 'readHostFile', path: 'welcome.txt', verdict: 'allowed', status: 200 },
    { tool: 'readHostFile', path: 'private-notes.txt', verdict: 'refused', status: 403 },
  ]);
  assert.deepEqual(data('worker.network.blocked'), [{ probe: 'http://127.0.0.1:9' }]);
  assert.equal(data('gateway.usage')[0]!.requests, 2);
  // References and decisions only: no file contents.
  assert.doesNotMatch(JSON.stringify(events), /Hello from the host|does not cover this file/);
});

test('records a refused admission when the grant names a file the tool cannot read, and starts no agent', async () => {
  const { run, events } = await recordedRun({ ...quickstartRuntime, tool: { ...quickstartRuntime.tool, grantedPaths: ['missing.txt'] } });
  assert.equal(run.status, 'failed');
  const denial = events.find(event => event.type === 'admission.denied');
  assert.deepEqual(denial?.data.failedChecks, ['host-files.granted-paths']);
  assert.ok(!events.some(event => event.type === 'agent.started' || event.type === 'tools.admitted'));
  assert.equal(events.at(-1)?.type, 'cleanup.completed');
});
