import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { exportRunOtlp, listRunHistory, otlpSignals, readRunHistory } from '../public-api/telemetry.js';

// Runs the Codex starter's own host-side code (templates/codex/support) against a fake OpenAI endpoint, the way
// codex-model-gateway.test.ts does: the model gateway's `fetch` is replaced, nothing else. The worker is a stand-in for the
// Docker worker that makes the calls Codex makes, through the real gateway, so no Docker and no network are used.
// The templates import the package by name, which resolves to dist/ (npm ci and npm run build create it).
const templates = fileURLToPath(new URL('../../templates/codex/', import.meta.url));
const recordedRequest = JSON.parse(readFileSync(new URL('../../test/fixtures/codex-0.159.2-gpt-6-luna-request.json', import.meta.url), 'utf8')).request;
const SYNTHETIC_KEY = 'synthetic-starter-test-key-0123456789';

interface UpstreamCall { url: string; authorization: string | undefined; body: string }
interface WorkerCall { command: string; args: string[]; input: string }
interface WorkerRecord { loaded: Array<{ path: string; text: string }>; setup: string[]; resources: unknown; run: WorkerCall | undefined; httpStatuses: number[] }

let previousKey: string | undefined;
before(() => { previousKey = process.env.OPENAI_API_KEY; process.env.OPENAI_API_KEY = SYNTHETIC_KEY; });
after(() => { if (previousKey === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = previousKey; });

const load = (path: string) => import(new URL(path, `file://${templates}`).href);

function fakeOpenAi(calls: UpstreamCall[]): typeof fetch {
  return async (url, request) => {
    calls.push({ url: String(url), authorization: (request?.headers as Record<string, string>).authorization, body: String(request?.body) });
    if (String(url).endsWith('/input_tokens')) return Response.json({ object: 'response.input_tokens', input_tokens: 12_000 });
    const completed = { type: 'response.completed', response: { usage: { input_tokens: 12_000, output_tokens: 150 } } };
    return new Response(`data: ${JSON.stringify(completed)}\n\n`, { headers: { 'content-type': 'text/event-stream' } });
  };
}

function filesIn(directory: string): Array<{ path: string; text: string }> {
  return readdirSync(directory, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name)).map(path => ({ path, text: readFileSync(path, 'utf8') }));
}

/** What the worker is given and what it did, as the trusted side sees them. */
function fakeWorkerTarget(record: WorkerRecord, act: typeof actLikeCodex = actLikeCodex, setup: { exitCode: number; log: string } = { exitCode: 0, log: '' }) {
  return () => ({
    close: async () => {},
    provision: async (resources: unknown) => {
      record.resources = resources;
      return {
        workspace: '/workspace',
        load: async (directory: string) => { record.loaded = filesIn(directory); },
        setup: async (commands: string[]) => { record.setup = commands; return { exitCode: setup.exitCode, seconds: 0, timedOut: false }; },
        isolate: async () => ({ address: '127.0.0.1', connect: async () => {}, close: async () => {} }),
        run: async (request: WorkerCall) => {
          if (request.command === 'tail') return setup.log;
          record.run = request;
          return act(JSON.parse(request.input), record.httpStatuses);
        },
      };
    },
  });
}

/** The calls Codex makes: list the tools, call the tool twice, and ask the model, all with the gateway token. */
async function actLikeCodex(input: { endpoint: string; token: string; model: string }, statuses: number[]): Promise<string> {
  const headers = { authorization: `Bearer ${input.token}`, 'content-type': 'application/json' };
  const post = async (path: string, body: unknown) => {
    const response = await fetch(`${input.endpoint}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
    statuses.push(response.status);
    return response;
  };
  assert.equal((await fetch(`${input.endpoint}/tools`, { headers })).status, 200);
  const allowed = await post('/tools/readHostFile', { path: 'welcome.txt' });
  assert.match(await allowed.text(), /Hello from the host/);
  await post('/tools/readHostFile', { path: 'private-notes.txt' });
  await post('/tools/readHostFile', { path: 'not a valid path!' });
  await (await post('/v1/responses', { ...recordedRequest, model: input.model })).text();
  return 'welcome.txt was read.\nprivate-notes.txt was refused.\n';
}

test('the Codex starter run: the key goes only upstream, the worker never receives it, and the report comes from the gateway', async () => {
  const { runtime } = await load('runtime.mjs');
  const { runCodexStarter } = await load('support/worker-run.mjs');
  const upstream: UpstreamCall[] = [];
  const record: WorkerRecord = { loaded: [], setup: [], httpStatuses: [], run: undefined, resources: undefined };
  const lines: string[] = [];

  await runCodexStarter({ runtime, report: (line: string) => lines.push(line), dockerTarget: fakeWorkerTarget(record), modelFetch: fakeOpenAi(upstream) });

  // The model provider received the key, once for counting and once for generating, and nothing else did.
  assert.deepEqual(upstream.map(call => [call.url, call.authorization]),
    [['https://api.openai.com/v1/responses/input_tokens', `Bearer ${SYNTHETIC_KEY}`], ['https://api.openai.com/v1/responses', `Bearer ${SYNTHETIC_KEY}`]]);
  assert.ok(upstream.every(call => !call.body.includes(SYNTHETIC_KEY)));

  // The worker's inputs: its resources, the files loaded into it, the install commands, and the run command, arguments and input.
  assert.deepEqual(record.setup, ['npm ci --no-audit --no-fund']);
  assert.deepEqual(record.loaded.map(file => file.path.slice(file.path.lastIndexOf('/') + 1)).sort(), ['activity.mjs', 'agent.mjs', 'mcp.mjs', 'package-lock.json', 'package.json', 'thread-activity.mjs']);
  const workerInputs = [JSON.stringify(record.resources), JSON.stringify(record.run), record.setup.join('\n'), ...record.loaded.map(file => file.text)];
  for (const text of workerInputs) assert.ok(!text.includes(SYNTHETIC_KEY) && !text.includes('OPENAI_API_KEY=') && !/\bsk-[A-Za-z0-9-]{8,}/.test(text));
  assert.deepEqual(Object.keys(JSON.parse(record.run!.input)).sort(), ['endpoint', 'model', 'task', 'timeoutMs', 'token', 'version']);
  assert.ok(!('env' in record.run!));
  assert.ok(!lines.join('\n').includes(SYNTHETIC_KEY));
  // The host's files are not loaded into the worker.
  assert.ok(record.loaded.every(file => !file.text.includes('The grant covers this file')));

  // The gateway's record: one allowed read, one refused by the grant, and one rejected for its input. The model never says so.
  assert.deepEqual(lines, [
    'Installing Codex in the worker',
    '',
    [
      '  ✓ read welcome.txt         allowed',
      '  ✗ read private-notes.txt   refused   not in the grant',
      '  ! read (invalid path)      failed    the path is not valid',
    ].join('\n'),
    '',
    'Codex said:',
    '  welcome.txt was read.\n  private-notes.txt was refused.',
    '',
    'Model use: 1 requests, 12000 input and 150 output tokens, about $0.026.',
    'Cleaned up the worker and everything it used.',
  ]);
});

test('the Codex starter run refuses a Codex version that does not match the worker lockfile before provisioning anything', async () => {
  const { runtime } = await load('runtime.mjs');
  const { runCodexStarter } = await load('support/worker-run.mjs');
  let provisioned = false;
  await assert.rejects(runCodexStarter({ runtime: { ...runtime, harness: { ...runtime.harness, version: '0.0.1' } }, report: () => {},
    dockerTarget: () => { provisioned = true; throw Error('should not be reached'); } }), /asks for Codex 0\.0\.1, but worker\/package\.json pins 0\.159\.2/);
  assert.equal(provisioned, false);
});

test('the Codex starter run says so when Codex made no tool calls', async () => {
  const { runtime } = await load('runtime.mjs');
  const { runCodexStarter } = await load('support/worker-run.mjs');
  const record: WorkerRecord = { loaded: [], setup: [], httpStatuses: [], run: undefined, resources: undefined };
  const lines: string[] = [];
  await runCodexStarter({ runtime, report: (line: string) => lines.push(line), modelFetch: fakeOpenAi([]),
    dockerTarget: fakeWorkerTarget(record, async () => 'I did not use the tool.\n') });
  assert.deepEqual(lines.slice(0, 3), ['Installing Codex in the worker', '', '  (Codex made no tool calls)']);
  assert.equal(lines.at(-1), 'Cleaned up the worker and everything it used.');
});

/** A model request makes the gateway count one request, so the report can show how far the model got before Codex failed. */
async function askModelThenFail(input: { endpoint: string; token: string; model: string }, statuses: number[], output: string | Error): Promise<string> {
  await actLikeCodex(input, statuses);
  if (output instanceof Error) throw output;
  return output;
}

test('a failing Codex is reported with its reason, the gateway record and the model use, then the run fails and cleans up', async () => {
  const { runtime } = await load('runtime.mjs');
  const { runCodexStarter } = await load('support/worker-run.mjs');
  const failure = '  ! Codex exited with code 3\n  stderr, last 1 lines:\n    boom';
  for (const [agentOutput, expected] of [[failure, failure], [Error('Process failed'), '  ! Codex could not be run in the worker: Process failed']] as const) {
    const record: WorkerRecord = { loaded: [], setup: [], httpStatuses: [], run: undefined, resources: undefined };
    const lines: string[] = [];
    await assert.rejects(runCodexStarter({ runtime, report: (line: string) => lines.push(line), modelFetch: fakeOpenAi([]),
      dockerTarget: fakeWorkerTarget(record, (input, statuses) => askModelThenFail(input, statuses, agentOutput)) }),
      /The run did not go as expected: see the lines marked !/);
    assert.deepEqual(lines.slice(2), [
      [
        '  ✓ read welcome.txt         allowed',
        '  ✗ read private-notes.txt   refused   not in the grant',
        '  ! read (invalid path)      failed    the path is not valid',
      ].join('\n'),
      '',
      expected,
      '',
      'Model use: 1 requests, 12000 input and 150 output tokens, about $0.026.',
      'Cleaned up the worker and everything it used.',
    ]);
  }
});

test('a failed Codex install prints the installer log without secrets, then the run fails and cleans up', async () => {
  const { runtime } = await load('runtime.mjs');
  const { runCodexStarter } = await load('support/worker-run.mjs');
  const record: WorkerRecord = { loaded: [], setup: [], httpStatuses: [], run: undefined, resources: undefined };
  const lines: string[] = [];
  const log = 'npm error network timeout\nnpm error Authorization: Bearer abc123def456\nnpm error sk-abcdefghijklmnop\n';
  await assert.rejects(runCodexStarter({ runtime, report: (line: string) => lines.push(line), modelFetch: fakeOpenAi([]),
    dockerTarget: fakeWorkerTarget(record, actLikeCodex, { exitCode: 1, log }) }), /The run did not go as expected/);
  assert.deepEqual(lines, ['Installing Codex in the worker', '  ! The Codex install failed with exit code 1',
    '  installer output, last 3 lines:\n    npm error network timeout\n    npm error Authorization: Bearer [removed]\n    npm error [key removed]',
    'Cleaned up the worker and everything it used.']);
  assert.equal(record.run, undefined);
});

test('a failing phase of the run names the phase, not just "Process failed"', async () => {
  const { runtime } = await load('runtime.mjs');
  const { runCodexStarter } = await load('support/worker-run.mjs');
  const lines: string[] = [];
  const target = () => ({ close: async () => {}, provision: async () => ({ workspace: '/workspace', load: async () => {},
    setup: async () => ({ exitCode: 0, seconds: 0, timedOut: false }), run: async () => '',
    isolate: async () => { throw Error('Process failed'); } }) });
  await assert.rejects(runCodexStarter({ runtime, report: (line: string) => lines.push(line), dockerTarget: target }),
    /^Error: Could not isolate the worker: Process failed$/);
  assert.equal(lines.at(-1), 'Cleaned up the worker and everything it used.');
});

const agentSource = readFileSync(join(templates, 'worker/agent.mjs'), 'utf8');
// Built at run time: a literal 64-character hex string here reads as a real key to secret scanners.
const GATEWAY_TOKEN = 'starter-test-token-'.repeat(4);

/** Runs the real worker/agent.mjs against a fake `codex` script, with the worker's fixed paths moved into a temporary folder. */
function runAgentWith(codexScript: string | undefined, input: Record<string, unknown> = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'codex-agent-test-'));
  try {
    const binaryDirectory = join(directory, 'repository', 'node_modules', '.bin');
    mkdirSync(binaryDirectory, { recursive: true });
    if (codexScript !== undefined) writeFileSync(join(binaryDirectory, 'codex'), `#!/bin/sh\n${codexScript}\n`, { mode: 0o755 });
    const source = agentSource.replaceAll('/workspace/repository', join(directory, 'repository')).replaceAll('/workspace/user', join(directory, 'user'));
    writeFileSync(join(directory, 'agent.mjs'), source);
    for (const file of ['activity.mjs', 'thread-activity.mjs']) writeFileSync(join(directory, file), readFileSync(join(templates, 'worker', file)));
    return spawnSync(process.execPath, [join(directory, 'agent.mjs')], { encoding: 'utf8', timeout: 30_000, input: JSON.stringify({
      endpoint: 'http://127.0.0.1:1', token: GATEWAY_TOKEN, version: '0.159.2', model: 'm', task: 'do it', timeoutMs: 20_000, ...input }) });
  } finally { rmSync(directory, { recursive: true, force: true }); }
}
const versionThen = (rest: string) => `if [ "$1" = "--version" ]; then echo "codex-cli 0.159.2"; exit 0; fi\n${rest}`;

test('the Codex launcher prints Codex\'s final message on success', () => {
  const result = runAgentWith(versionThen(`case " $* " in
  *" --json "*) exit 3 ;;
  *" --ephemeral "*) ;;
  *) exit 4 ;;
esac
cat > /dev/null
echo "  Done."
echo "Second line."`));
  assert.equal(result.status, 0);
  assert.equal(result.stdout, 'Done.\nSecond line.\n');
});

test('the Codex launcher reports a failing Codex with the tail of its output, without the token or key-like strings', () => {
  const noisy = Array.from({ length: 40 }, (_, number) => `echo "stderr line ${number + 1}" >&2`).join('\n');
  const result = runAgentWith(versionThen(`cat > /dev/null\n${noisy}\necho "Authorization: Bearer abc123SECRET" >&2\necho "token ${GATEWAY_TOKEN} sk-abcdefghijk12345" >&2\necho out-line\nexit 3`));
  assert.equal(result.status, 0, 'a failing exit would make the runtime discard the output');
  const [first, ...rest] = result.stdout.split('\n');
  assert.equal(first, '  ! Codex exited with code 3');
  assert.ok(result.stdout.includes('  stderr, last 30 lines:'));
  assert.ok(result.stdout.includes('    Authorization: Bearer [removed]'));
  assert.ok(result.stdout.includes('    token [token removed] [key removed]'));
  assert.ok(result.stdout.includes('  stdout, last 1 lines:\n    out-line'));
  assert.ok(!result.stdout.includes('stderr line 10\n') && result.stdout.includes('stderr line 40'));
  for (const secret of [GATEWAY_TOKEN, 'abc123SECRET', 'sk-abcdefghijk12345']) assert.ok(!result.stdout.includes(secret) && !result.stderr.includes(secret));
  assert.ok(rest.every(line => !line.startsWith('  !')));
});

test('the Codex launcher says when Codex has the wrong version, cannot start, or runs out of time', () => {
  assert.match(runAgentWith('echo "codex-cli 9.9.9"').stdout, /^ {2}! Codex version is 9\.9\.9, expected 0\.159\.2\n/);
  assert.match(runAgentWith(undefined).stdout, /^ {2}! Codex did not start: ENOENT\n/);
  const slow = runAgentWith(versionThen('sleep 10'), { timeoutMs: 1_000 });
  assert.equal(slow.status, 0);
  assert.match(slow.stdout, /^ {2}! Codex did not finish within 1 seconds\n/);
});

test('the worker reports subagent lineage and tool metadata without collecting content', () => {
  const payload = [
    { type: 'thread.started', thread_id: 'parent-1' },
    { type: 'item.completed', item: { id: 'item_0', type: 'collab_tool_call', tool: 'spawn_agent',
      sender_thread_id: 'parent-1', receiver_thread_ids: ['child-1'], prompt: 'private-spawn-prompt',
      agents_states: { 'child-1': { status: 'running', message: 'private-agent-message' } }, status: 'completed' } },
    { type: 'item.completed', item: { id: 'item_1', type: 'mcp_tool_call', server: 'host_files', tool: 'readHostFile',
      arguments: { path: 'private-tool-argument' }, result: { content: 'private-tool-result' }, status: 'completed' } },
    { type: 'item.completed', item: { id: 'item_2', type: 'agent_message', text: 'Done.' } },
    { type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } },
  ].map(event => JSON.stringify(event)).join('\n');
  const rollout = [
    { type: 'session_meta', payload: { id: 'child-1', source: { subagent: { thread_spawn: { parent_thread_id: 'parent-1', depth: 1, agent_role: 'explorer' } } } } },
    { type: 'event_msg', payload: { type: 'task_started' } },
    { type: 'response_item', payload: { type: 'function_call', call_id: 'child-call', name: 'readHostFile', arguments: 'private-child-argument' } },
    { type: 'response_item', payload: { type: 'function_call_output', call_id: 'child-call', output: 'private-child-result' } },
    { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'McpToolCall', id: 'child-call', tool: 'readHostFile', status: 'completed', result: 'private-mcp-result' } } },
    { type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 8, output_tokens: 4 } } } },
    { type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'private-child-message' } },
  ].map((event, index) => JSON.stringify({ ...event, timestamp: `2026-12-03T12:00:0${index}.000Z` })).join('\n');
  const script = `case " $* " in
  *" --ephemeral "*) exit 3 ;;
  *" --json "*) ;;
  *) exit 4 ;;
esac
cat > /dev/null
cat <<'EVENTS'
${payload}
EVENTS`;
  const noRollout = runAgentWith(versionThen(script), { captureActivity: true });
  assert.equal(JSON.parse(noRollout.stdout).activity.partial, true);
  const result = runAgentWith(versionThen(`mkdir -p "$CODEX_HOME/sessions/test"\ncat > "$CODEX_HOME/sessions/test/rollout-child.jsonl" <<'ROLLOUT'\n${rollout}\nROLLOUT\n${script}`), { captureActivity: true });
  assert.equal(result.status, 0);
  const report = JSON.parse(result.stdout);
  assert.equal(report.output, 'Done.');
  assert.equal(report.activity.partial, false);
  assert.deepEqual(report.activity.events[1].receivers, ['child-1']);
  assert.deepEqual(report.activity.events[1].states, [['child-1', 'running']]);
  assert.equal(report.activity.events[2].tool, 'readHostFile');
  assert.deepEqual(report.activity.events.find((event: { type: string }) => event.type === 'turn.completed').usage, { input_tokens: 10, output_tokens: 5 });
  const child = report.activity.events.filter((event: { threadId?: string }) => event.threadId === 'child-1');
  assert.equal(child[0].parentThreadId, 'parent-1');
  assert.equal(child[0].role, 'explorer');
  assert.equal(child[2].tool, 'readHostFile');
  assert.equal(child[3].callId, 'child-call');
  assert.equal(child[4].status, 'completed');
  assert.deepEqual(child[5].usage, { input_tokens: 8, output_tokens: 4 });
  assert.ok(!result.stdout.includes('private-'));
});

test('run history retains gateway decisions and Codex child activity under one run ID', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'codex-run-history-'));
  try {
    const { runtime } = await load('runtime.mjs');
    const { beginStarterRunJournal, codexOtlpContext } = await load('support/starter-telemetry.mjs');
    const { runCodexStarter } = await load('support/worker-run.mjs');
    const history = beginStarterRunJournal(runtime, { directory });
    assert.ok(history);
    assert.deepEqual(listRunHistory(directory).runs.map((run: { status: string }) => run.status), ['started']);
    const workerRecord: WorkerRecord = { loaded: [], setup: [], httpStatuses: [], run: undefined, resources: undefined };
    await runCodexStarter({
      runtime, history, report: () => {}, modelFetch: fakeOpenAi([]),
      dockerTarget: fakeWorkerTarget(workerRecord, async (input, statuses) => {
        await actLikeCodex(input, statuses);
        return JSON.stringify({ output: 'Done.', activity: { partial: false, events: [{
          type: 'item.completed', kind: 'collab_tool_call', id: 'item_1', tool: 'spawn_agent',
          sender: 'parent-1', receivers: ['child-1'], states: [['child-1', 'completed']], prompt: 'never-retain-me',
        }] } });
      }),
    });
    history.finish('succeeded');
    const record = readRunHistory(history.runId, directory);
    assert.ok(record);
    const { run, events } = record;
    assert.equal(run.status, 'succeeded');
    assert.ok(run.finishedAt);
    const decisions = events.filter(event => event.type === 'tool.completed').map(event => event.data.verdict);
    assert.deepEqual(decisions, ['allowed', 'refused', 'failed']);
    assert.equal(events.filter(event => event.type === 'tool.started').length, 3);
    assert.equal(events.find(event => event.source === 'codex')?.data.sender, 'parent-1');
    assert.ok(events.some(event => event.type === 'model.usage'));
    assert.deepEqual(events.find(event => event.type === 'model.request.completed')?.data.usage,
      { inputTokens: 12_000, outputTokens: 150, cachedInputTokens: 0, reasoningTokens: 0 });
    assert.ok(events.some(event => event.type === 'cleanup.completed'));
    // The run-context events the console reads, recorded by preflight and admission themselves: the report, then the admitted grants.
    const admitted = events.find(event => event.type === 'tools.admitted')?.data as { tools: { name: string }[]; grants: unknown[]; requiredChecks: string[] } | undefined;
    assert.deepEqual(admitted?.tools.map(tool => tool.name), ['readHostFile']);
    assert.equal(admitted?.grants.length, 1);
    // The starter's host-files inspector decided both of its checks, and admission required them.
    assert.deepEqual(admitted?.requiredChecks, ['host-files.granted-paths', 'host-files.secret-names']);
    const preflight = events.findIndex(event => event.type === 'preflight.completed' && event.data.coverage);
    assert.ok(preflight >= 0 && preflight < events.findIndex(event => event.type === 'tools.admitted'));
    const checks = (events[preflight]!.data as { checks: { id: string; status: string }[] }).checks;
    assert.deepEqual(checks.map(check => [check.id, check.status]), [['host-files.granted-paths', 'clear'], ['host-files.secret-names', 'clear']]);
    const exportLogs = otlpSignals.logs(record, codexOtlpContext).resourceLogs[0]!.scopeLogs[0]!.logRecords;
    assert.equal(new Set(exportLogs.map((log: { traceId: string }) => log.traceId)).size, 1);
    assert.ok(exportLogs.some((log: { eventName: string }) => log.eventName === 'gateway.tool.completed'));
    const spans = otlpSignals.traces(record, codexOtlpContext).resourceSpans[0]!.scopeSpans[0]!.spans;
    const modelSpan = spans.find(span => span.name.startsWith('chat '));
    const modelLog = exportLogs.find((log: { eventName: string }) => log.eventName === 'gateway.model.request.completed');
    assert.ok(modelSpan && modelLog);
    assert.equal(modelSpan.spanId, modelLog.spanId);
    assert.equal(modelSpan.parentSpanId, spans[0]!.spanId);
    assert.equal(spans.filter(span => span.status.code === 2).length, 2);
    const metrics = otlpSignals.metrics(record, codexOtlpContext).resourceMetrics[0]!.scopeMetrics[0]!.metrics;
    assert.equal(metrics.find(metric => metric.name === 'gen_ai.client.token.usage')?.histogram.dataPoints[0]?.sum, 12_000);
    const destinations: string[] = [];
    const warnings: string[] = [];
    await exportRunOtlp(record, codexOtlpContext, {
      env: {
        OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4318/otel',
        OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: 'http://localhost:4318/custom-logs',
        OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Bearer%20synthetic-collector-key',
      },
      warn: (signal: string) => warnings.push(signal),
      request: async (url: URL, init: RequestInit) => {
        destinations.push(url.pathname);
        assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer synthetic-collector-key');
        assert.ok(!String(init.body).includes(SYNTHETIC_KEY));
        return url.pathname === '/custom-logs'
          ? Response.json({ partialSuccess: { rejectedLogRecords: '1' } }) : Response.json({});
      },
    });
    assert.deepEqual(destinations.sort(), ['/custom-logs', '/otel/v1/metrics', '/otel/v1/traces']);
    assert.deepEqual(warnings, ['logs']);
    assert.equal(readRunHistory('../runtime.json', directory), undefined);
    assert.ok(!JSON.stringify({ run, events, exportLogs }).includes('never-retain-me'));
    assert.ok(!JSON.stringify({ run, events, exportLogs }).includes(SYNTHETIC_KEY));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
