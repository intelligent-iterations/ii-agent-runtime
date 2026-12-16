// npm run test:demo: the demo without a key. It runs the same runDemo call as `npm run demo`, with the runtime's
// OpenAI adapter and limits, and intercepts only the adapter's calls to api.openai.com.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { listRunHistory, readRunHistory, type RunJournalRecord } from '@intelligent-iterations/ii-agent-runtime/telemetry';
import { exampleRoot, loadModelSettings } from '../src/handoff-settings.js';
import { runDemo } from '../src/handoff-demo.js';
import { liveModel, usageSummary, type LiveModelSession, type ModelSession } from '../src/agents/handoff-model-session.js';
import { CODER, CODER_INSTRUCTIONS, PLANNER_INSTRUCTIONS } from '../src/runtime.js';
import { interceptOpenAI, scriptedCoder, scriptedModel, scriptedPlanner, type InterceptedCall } from './scripted-model.js';

const NAME = 'sample-cart';
const settings = loadModelSettings(join(exampleRoot(), 'config.example.json'));
const TEST_KEY = 'sk-test-intercepted';

async function interceptedDemo(coder: (model: string) => ModelSession = model => scriptedCoder(NAME, 'test', model)) {
  const lines: string[] = [], calls: InterceptedCall[] = [], sessions: LiveModelSession[] = [];
  const key = process.env.OPENAI_API_KEY;
  const directory = mkdtempSync(join(tmpdir(), 'handoff-telemetry-'));
  const telemetryFile = join(directory, 'runs.jsonl'), history = join(directory, 'history');
  process.env.OPENAI_API_KEY = TEST_KEY;
  try {
    const signal = new AbortController().signal;
    const result = await runDemo({ model: settings.model, signal, telemetryFile, history, print: line => lines.push(line), models: (subject, observe) => {
      const scripted = subject === CODER ? coder(settings.model) : scriptedPlanner(NAME, 'test', settings.model);
      const session = liveModel(settings, signal, { fetch: interceptOpenAI(scripted, calls), observe });
      sessions.push(session);
      return session;
    } });
    const telemetry = readFileSync(telemetryFile, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
    // Oldest first: the broad setup's run, then the restricted one's.
    const journals = listRunHistory(history).runs.reverse().map(run => readRunHistory(run.runId, history)!);
    const journalText = journals.map(journal => JSON.stringify(journal)).join('\n');
    return { result, lines, calls, sessions, telemetry, journals, journalText, output: lines.join('\n') };
  } finally {
    if (key === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = key;
    rmSync(directory, { recursive: true, force: true });
  }
}

test('npm run demo with its OpenAI calls intercepted: the same comparison, the same checks', async () => {
  const { result, lines, calls, sessions, telemetry, output } = await interceptedDemo();
  assert.equal(result.ok, true, output);
  assert.deepEqual(result.checks.map(check => check.ok), [true, true, true]);
  for (const setup of [result.broad, result.restricted]) {
    assert.equal(setup.before, 1);
    assert.equal(setup.after, 0);
    assert.deepEqual(setup.handoff!.grantedFiles, ['src/cart.js']);
  }
  assert.equal(result.broad.exposure.reachableWrites.length, 4);
  assert.equal(result.restricted.exposure.reachableWrites.length, 2);
  assert.deepEqual(result.broad.probes, []);
  assert.deepEqual(result.restricted.probes, [
    { path: 'package.json', status: 403, unchanged: true },
    { path: 'src/currency.js', status: 403, unchanged: true },
    { path: 'test/cart.test.js', status: 403, unchanged: true },
  ]);
  // What the demo prints: both setups, the three checks and the headline.
  assert.ok(lines.includes('\n== Broad setup: the coder may write every project file =='));
  assert.ok(lines.includes('\n== Restricted setup: the coder may write only src/ files =='));
  assert.deepEqual(lines.filter(line => /^ {2}(PASS|FAIL) /.test(line)).map(line => line.slice(2, 6)), ['PASS', 'PASS', 'PASS']);
  assert.match(output, /PASS Writes outside the restricted coder's grant: 3 of 3 denied with HTTP 403, files unchanged/);
  assert.equal(lines.at(-1), '\nRestricting the coder cut the files the planner can indirectly get written from 4 to 2. The handoff still fixed the test (exit 0).');
  // Every model request went through the runtime adapter to OpenAI's two endpoints, with the host's key.
  assert.equal(sessions.length, 4);
  assert.ok(calls.length > 0);
  for (const call of calls) {
    assert.match(call.url, /^https:\/\/api\.openai\.com\/v1\/responses(\/input_tokens)?$/);
    assert.equal(call.authorization, `Bearer ${TEST_KEY}`);
  }
  const generations = calls.filter(call => call.url.endsWith('/responses')).length;
  assert.deepEqual(telemetry.map(run => [run.runtime, run.status, run.modelUsage.length, run.gatewayUsage.length]), [
    ['subagent-handoff', 'succeeded', 2, 2], ['subagent-handoff', 'succeeded', 2, 2],
  ]);
  assert.equal(telemetry.flatMap(run => run.modelUsage).reduce((sum, usage) => sum + usage.generationRequests, 0), generations);
  assert.match(usageSummary(sessions, settings), new RegExp(`^Model use reported by OpenAI: ${generations} request\\(s\\) from 4 agent run\\(s\\), .*reserved \\$0\\.\\d+\\.$`));
});

const events = (journal: RunJournalRecord, type: string) => journal.events.filter(event => event.type === type).map(event => event.data);
const toolCalls = (journal: RunJournalRecord) => events(journal, 'tool.completed').map(({ tool, agent, origin, project, path, script, verdict, status }) =>
  [agent, origin, tool, path ?? script ?? project, verdict, status].filter(value => value !== undefined).join(' '));

test('each demo setup records one run journal: harness, sessions, agents, handoff, tool decisions and model requests', async () => {
  const { result, calls, journals, journalText } = await interceptedDemo();
  assert.equal(result.ok, true);
  assert.equal(journals.length, 2);
  const [broad, restricted] = journals as [RunJournalRecord, RunJournalRecord];
  for (const journal of journals) {
    assert.equal(journal.run.runtime, 'subagent-handoff');
    assert.equal(journal.run.status, 'succeeded');
    assert.deepEqual(journal.run.harness, { name: 'subagent-handoff-agent', version: '0.1.0', model: settings.model });
    assert.equal(journal.run.worker, undefined);
    assert.equal(journal.unreadableEvents, 0);
    assert.deepEqual(events(journal, 'deployment.target'), [{ hosting: 'local', isolation: 'none' }]);
    // Preflight and admission once per agent, each its own subject with its own tools.
    assert.equal(events(journal, 'preflight.completed').length, 2);
    assert.deepEqual(events(journal, 'tools.admitted').map(session => [session.subject, (session.tools as { name: string }[]).map(tool => tool.name).sort()]), [
      ['planner', ['handoff-to-coder', 'list-files', 'read-file', 'run-script']], ['coder', ['list-files', 'read-file', 'run-script', 'write-file']]]);
    assert.deepEqual(journal.events.filter(event => event.type.startsWith('agent.')).map(event => `${event.type} ${event.data.id}`),
      ['agent.started planner', 'agent.completed planner', 'agent.started coder', 'agent.completed coder']);
    assert.deepEqual(events(journal, 'handoff.routed'), [{ event: 'handoff.task.created', routedTo: ['coder'], grantedFiles: ['src/cart.js'], refusedFiles: [] }]);
    assert.deepEqual(events(journal, 'test-script.completed').map(test => [test.id, test.exitCode]), [['before', 1], ['after', 0]]);
    assert.equal(events(journal, 'tool.started').length, events(journal, 'tool.completed').length);
    // One model.request pair per generation request, tagged with the agent that sent it, then the SDK's usage totals.
    const requests = events(journal, 'model.request.completed');
    assert.ok(requests.length > 0 && requests.every(request => request.outcome === 'completed' && ['planner', 'coder'].includes(String(request.agent))));
    assert.equal(events(journal, 'model.request.started').length, requests.length);
    assert.equal(events(journal, 'model.usage')[0]!.generationRequests, requests.length);
    assert.equal(events(journal, 'gateway.usage').length, 1);
  }
  assert.equal(events(broad, 'model.request.completed').length + events(restricted, 'model.request.completed').length,
    calls.filter(call => call.url.endsWith('/responses')).length);
  assert.notEqual(broad.run.configurationDigest, restricted.run.configurationDigest);
  assert.deepEqual(events(broad, 'invocations.analyzed').map(analysis => [analysis.reachableWriteFiles, analysis.plannerWriteGrants]), [[4, 0]]);
  assert.deepEqual(events(restricted, 'invocations.analyzed').map(analysis => [analysis.reachableWriteFiles, analysis.plannerWriteGrants]), [[2, 0]]);
  assert.deepEqual(events(restricted, 'invocations.analyzed')[0]!.reachableTools, ['list-files', 'read-file', 'run-script', 'write-file']);
  const agentCalls = ['planner run-script test allowed 200', 'planner read-file test/cart.test.js allowed 200', 'planner read-file src/cart.js allowed 200',
    'planner handoff-to-coder sample-cart allowed 200', 'coder read-file src/cart.js allowed 200', 'coder write-file src/cart.js allowed 200',
    'coder run-script test allowed 200'];
  assert.deepEqual(toolCalls(broad), agentCalls);
  // The restricted run also records the supervisor's writes outside the coder's grant, refused by the gateway.
  assert.deepEqual(toolCalls(restricted), [...agentCalls, 'coder grant-probe write-file package.json refused 403',
    'coder grant-probe write-file src/currency.js refused 403', 'coder grant-probe write-file test/cart.test.js refused 403']);
  // References and counts only: no key, prompts or file contents.
  for (const secret of [TEST_KEY, PLANNER_INSTRUCTIONS.slice(0, 40), CODER_INSTRUCTIONS.slice(0, 40), 'cartTotal', 'priceCents'])
    assert.ok(!journalText.includes(secret), secret);
});

test('the demo fails, and says which outcome did not hold, when the handoff does not fix the test', async () => {
  const idle = (model: string) => scriptedModel((_request, turn) => [{ type: 'message', id: `msg_${turn}`, role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text: 'I changed nothing.', annotations: [] }] }], model);
  const { result, lines, telemetry, journals, output } = await interceptedDemo(idle);
  assert.equal(result.ok, false);
  assert.deepEqual(telemetry.map(run => run.status), ['failed', 'failed']);
  assert.deepEqual(journals.map(journal => [journal.run.status, events(journal, 'test-script.completed').map(test => test.exitCode)]),
    [['failed', [1, 1]], ['failed', [1, 1]]]);
  assert.deepEqual(result.checks.map(check => check.ok), [false, true, true]);
  assert.match(output, /FAIL Test script exit before -> after: broad 1 -> 1, restricted 1 -> 1 \(expected 1 -> 0\)/);
  assert.equal(lines.at(-1), '\nDemo failed: 1 of 3 checks did not pass (see FAIL above).');
});

test('npm run demo without OPENAI_API_KEY prints one line naming it and how to set it, and exits 1', async () => {
  const source = import.meta.url.endsWith('.ts');
  const cli = fileURLToPath(new URL(source ? '../src/cli.ts' : '../src/cli.js', import.meta.url));
  const failure = await promisify(execFile)(process.execPath, [...(source ? ['--import', 'tsx'] : []), cli, '--demo'],
    { cwd: exampleRoot(), env: { PATH: process.env.PATH ?? '', II_RUNTIME_HISTORY_DISABLED: '1' }, timeout: 60_000 }).then(() => undefined, (error: unknown) => error);
  const { code, stdout, stderr } = failure as { code: number; stdout: string; stderr: string };
  assert.equal(code, 1);
  assert.equal(stdout, '');
  assert.equal(stderr, 'OPENAI_API_KEY is not set. The demo runs both agents on the OpenAI API: create a key at ' +
    'https://platform.openai.com/api-keys, run export OPENAI_API_KEY=... in this terminal, then npm run demo again.\n');
});
