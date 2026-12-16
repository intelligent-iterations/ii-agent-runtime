import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runOtlpTraces } from './run-otlp.js';
import type { RunJournalEvent, RunJournalRecord } from './run-journal.js';

const at = (second: number) => new Date(Date.UTC(2026, 11, 15, 12, 0, second)).toISOString();

function journal(events: [second: number, source: string, type: string, data?: Record<string, unknown>][]): RunJournalRecord {
  return {
    run: { schemaVersion: 1, runId: '1797336000000-11111111-1111-4111-8111-111111111111', runtime: 'release-notes', status: 'succeeded',
      startedAt: at(0), finishedAt: at(59), durationMs: 59_000, configurationDigest: `sha256:${'a'.repeat(64)}` },
    events: events.map(([second, source, type, data = {}]): RunJournalEvent => ({ timestamp: at(second), source, type, data })),
  };
}

test('deployment stages are spans beside the run stages, and a failed stage is an error', () => {
  const record = journal([
    [1, 'runtime', 'deployment.validated'], [2, 'runtime', 'deployment.plan.started'], [5, 'runtime', 'deployment.plan.completed'],
    [6, 'runtime', 'deployment.host.started'], [20, 'runtime', 'deployment.host.failed'],
    [21, 'supervisor', 'agent.started'], [40, 'supervisor', 'agent.completed'],
  ]);
  const spans = runOtlpTraces(record, { harnessName: 'codex', modelProvider: 'openai' }).resourceSpans[0]!.scopeSpans[0]!.spans;
  const seconds = (span: typeof spans[number]) => (Number(BigInt(span.endTimeUnixNano) - BigInt(span.startTimeUnixNano)) / 1e9);
  assert.deepEqual(spans.map(span => [span.name, seconds(span), span.status.code]),
    [['agent run', 59, 0], ['deployment.plan', 3, 0], ['deployment.host', 14, 2], ['agent', 19, 0]]);
  const source = (name: string) => spans.find(span => span.name === name)!.attributes.find(item => item.key === 'ii.runtime.event.source')!.value;
  assert.deepEqual([source('deployment.plan'), source('agent')], [{ stringValue: 'runtime' }, { stringValue: 'supervisor' }]);
});
