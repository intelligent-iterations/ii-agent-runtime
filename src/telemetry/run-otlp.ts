import { createHash } from 'node:crypto';
import type { RunJournalEvent, RunJournalRecord, RunJournalSummary } from './run-journal.js';

export interface RunOtlpContext {
  harnessName: string;
  modelProvider: string;
}

type EventData = RunJournalEvent['data'];
interface TraceOperation {
  key: string;
  start: RunJournalEvent;
  end?: RunJournalEvent;
}
type CompletedOperation = TraceOperation & { end: RunJournalEvent };
type TraceIdentifiers = ReturnType<typeof traceIdentifiers>;

interface SpanContext {
  run: RunJournalSummary;
  ids: TraceIdentifiers;
  spanKeys: Set<string>;
  context: RunOtlpContext;
}

interface SpanDescription {
  name: string;
  kind?: number;
  statusCode: number;
  fields: EventData;
}

type TimedSpan = SpanDescription & {
  key: string;
  parentKey?: string | undefined;
  startTime: string;
  endTime: string;
};

const scope = { name: 'ii-agent-runtime.run-history' };
const durationBuckets = [0.01, 0.02, 0.04, 0.08, 0.16, 0.32, 0.64, 1.28, 2.56, 5.12, 10.24, 20.48, 40.96, 81.92];
const tokenBuckets = [1, 4, 16, 64, 256, 1024, 4096, 16384, 65536, 262144, 1048576, 4194304, 16777216, 67108864];
const ROOT_SPAN = 'run';
const INTERNAL_SPAN_KIND = 1;
const CLIENT_SPAN_KIND = 3;
const UNSET_STATUS = 0;
const ERROR_STATUS = 2;

export const otlpSignals = Object.freeze({ logs: runOtlpLogs, traces: runOtlpTraces, metrics: runOtlpMetrics });

/** Project a finalized local journal into correlated OTLP/HTTP JSON signals. */
export function runOtlpLogs({ run, events }: RunJournalRecord, context: RunOtlpContext) {
  const ids = traceIdentifiers(run);
  const spanKeys = new Set(traceOperations(events, context.harnessName).map(operation => operation.key));
  const logRecords = withRunLifecycle(run, events).map(event => logRecord(event, { run, ids, spanKeys, context }));
  return { resourceLogs: [{ resource: resource(run, context.harnessName), scopeLogs: [{ scope, logRecords }] }] };
}

export function runOtlpTraces({ run, events, unreadableEvents = 0 }: RunJournalRecord, context: RunOtlpContext) {
  const ids = traceIdentifiers(run);
  const operations = traceOperations(events, context.harnessName);
  const spanKeys = new Set(operations.map(operation => operation.key));
  const spans = operations.map(operation => operationSpan(operation, { run, ids, spanKeys, context }));
  if (run.finishedAt) spans.unshift(runSpan({ run, finishedAt: run.finishedAt, events, unreadableEvents, ids }));
  return { resourceSpans: [{ resource: resource(run, context.harnessName), scopeSpans: [{ scope, spans }] }] };
}

export function runOtlpMetrics({ run, events }: RunJournalRecord, context: RunOtlpContext) {
  const metrics = run.finishedAt !== undefined && run.durationMs !== undefined
    ? completedRunMetrics({ ...run, finishedAt: run.finishedAt, durationMs: run.durationMs }, events, context.modelProvider) : [];
  return { resourceMetrics: [{ resource: resource(run, context.harnessName), scopeMetrics: [{ scope, metrics }] }] };
}

function withRunLifecycle(run: RunJournalSummary, events: RunJournalEvent[]): RunJournalEvent[] {
  const timeline: RunJournalEvent[] = [{ timestamp: run.startedAt, source: 'supervisor', type: 'run.started', data: {} }, ...events];
  if (run.finishedAt) timeline.push({
    timestamp: run.finishedAt, source: 'supervisor', type: 'run.finished', data: { status: run.status, durationMs: run.durationMs },
  });
  return timeline;
}

function logRecord(event: RunJournalEvent, { run, ids, spanKeys, context }: SpanContext) {
  const { data, source, type } = event;
  const spanKey = [operationKey(event, context.harnessName), threadKey(data.threadId)]
    .find(candidate => candidate !== undefined && spanKeys.has(candidate));
  const usage = type === 'model.usage' || type === 'model.request.completed' ? modelUsage(data, run.harness?.model, context.modelProvider) : {};
  return {
    timeUnixNano: nanos(observedAt(event)), observedTimeUnixNano: nanos(event.timestamp),
    traceId: ids.traceId, spanId: ids.spanId(spanKey), eventName: `${source}.${type}`,
    body: { stringValue: JSON.stringify(data) },
    attributes: attributes({ 'ii.runtime.event.source': source, 'ii.runtime.run_id': run.runId, ...usage }),
  };
}

function traceOperations(events: RunJournalEvent[], harnessName: string): CompletedOperation[] {
  return [...threadIntervals(events), ...operationIntervals(events, harnessName)]
    .filter((operation): operation is CompletedOperation => operation.end !== undefined);
}

function threadIntervals(events: RunJournalEvent[]) {
  const threads = new Map<string, TraceOperation>();
  for (const event of events) {
    const key = threadKey(event.data.threadId);
    if (!key) continue;
    if (event.type === 'thread.discovered') threads.set(key, { key, start: event });
    const thread = threads.get(key);
    if (thread && observedAt(event) >= observedAt(thread.end ?? thread.start)) thread.end = event;
  }
  return threads.values();
}

function operationIntervals(events: RunJournalEvent[], harnessName: string) {
  const operations = new Map<string, TraceOperation>();
  for (const event of events) {
    const starts = event.type.endsWith('.started');
    const ends = event.type.endsWith('.completed') || event.type === 'thread.tool.result' || stageEnd(event);
    if (!starts && !ends) continue;
    const key = operationKey(event, harnessName);
    if (!key) continue;
    const operation = operations.get(key);
    if (starts && !operation) operations.set(key, { key, start: event });
    if (!starts && operation) operation.end = event;
  }
  return operations.values();
}

function threadKey(threadId: unknown) {
  return typeof threadId === 'string' && threadId ? `thread:${threadId}` : undefined;
}

// A stage recorded as a start and an end (agent.started, then agent.completed or agent.failed) is a span. The supervisor
// records the run's stages, and the runtime records its deployment's.
const STAGE_SOURCES = new Set(['supervisor', 'runtime']);
const STAGE_EVENT = /^([a-z][a-z.]*)\.(started|completed|failed)$/;

function stageEnd({ source, type }: RunJournalEvent) {
  return STAGE_SOURCES.has(source) && type.endsWith('.failed') && STAGE_EVENT.test(type);
}

function operationKey({ source, type, data }: RunJournalEvent, harnessName: string) {
  if (STAGE_SOURCES.has(source)) return STAGE_EVENT.test(type) ? `stage:${type.replace(STAGE_EVENT, '$1')}` : undefined;
  if (source === 'gateway' && type.startsWith('tool.') && data.callId) return `tool:${data.callId}`;
  if (source === 'gateway' && type.startsWith('model.request.') && Number.isSafeInteger(data.requestId)) return `model:${data.requestId}`;
  if (source === harnessName && type.startsWith('thread.tool.') && data.callId) return `${harnessName}-tool:${data.threadId}:${data.callId}`;
  if (source === harnessName && type.startsWith('item.') && data.id && data.kind) return `${harnessName}-item:${data.id}`;
  return undefined;
}

function operationSpan({ key, start, end }: CompletedOperation, { run, ids, spanKeys, context }: SpanContext) {
  const { threadId, parentThreadId } = start.data;
  const enclosingThread = start.type === 'thread.discovered' ? parentThreadId : threadId;
  const parentKey = threadKey(enclosingThread);
  const description = key.startsWith('stage:') ? describeStage(key.slice('stage:'.length), end)
    : start.type === 'model.request.started'
      ? describeModelRequest(start.data, end.data, { defaultModel: run.harness?.model, modelProvider: context.modelProvider })
      : describeActivity(start, end.data, context.harnessName);
  return buildSpan(ids, {
    key, parentKey: parentKey && spanKeys.has(parentKey) ? parentKey : undefined,
    startTime: observedAt(start), endTime: observedAt(end), ...description,
  });
}

function describeModelRequest(request: EventData, result: EventData,
  { defaultModel, modelProvider }: { defaultModel: string | undefined; modelProvider: string }): SpanDescription {
  return {
    name: `chat ${request.model}`, kind: CLIENT_SPAN_KIND,
    statusCode: ['failed', 'interrupted'].some(status => status === result.outcome) ? ERROR_STATUS : UNSET_STATUS,
    fields: { ...modelUsage(result, defaultModel, modelProvider), 'ii.runtime.model.outcome': result.outcome },
  };
}

function describeStage(stage: string, { source, type, data }: RunJournalEvent): SpanDescription {
  const failed = type.endsWith('.failed') || data.timedOut === true || typeof data.exitCode === 'number' && data.exitCode !== 0;
  return { name: stage, statusCode: failed ? ERROR_STATUS : UNSET_STATUS,
    fields: { 'ii.runtime.event.source': source, 'ii.runtime.stage.exit_code': data.exitCode } };
}

function describeActivity({ source, type, data }: RunJournalEvent, result: EventData, harnessName: string): SpanDescription {
  const toolRefused = source === 'gateway' && result.verdict !== 'allowed';
  const activityFailed = ['failed', 'declined', 'interrupted'].some(status => status === result.status);
  return {
    name: type === 'thread.discovered' ? `${harnessName} subagent` : String(data.tool ?? data.kind ?? 'tool'),
    statusCode: toolRefused || activityFailed ? ERROR_STATUS : UNSET_STATUS,
    fields: {
      'ii.runtime.event.source': source, 'ii.runtime.thread.id': data.threadId,
      'ii.runtime.thread.parent_id': data.parentThreadId, 'ii.runtime.thread.role': data.role,
      'ii.runtime.thread.depth': data.depth, 'ii.runtime.thread.path': data.agentPath,
      'ii.runtime.tool.call_id': data.callId, 'gen_ai.tool.name': data.tool,
      'ii.runtime.tool.decision': result.verdict, 'ii.runtime.harness.item.status': result.status,
    },
  };
}

function runSpan({ run, finishedAt, events, unreadableEvents, ids }:
  RunJournalRecord & { finishedAt: string; ids: TraceIdentifiers }) {
  const incompleteCapture = Boolean(run.droppedEvents || unreadableEvents) || events.some(event => event.type === 'capture.incomplete');
  return buildSpan(ids, {
    key: ROOT_SPAN, name: 'agent run', startTime: run.startedAt, endTime: finishedAt,
    statusCode: run.status === 'failed' ? ERROR_STATUS : UNSET_STATUS,
    fields: {
      'ii.runtime.run_id': run.runId, 'ii.runtime.name': run.runtime,
      'ii.runtime.config.digest': run.configurationDigest, 'ii.runtime.run.status': run.status,
      'ii.runtime.capture.dropped_events': run.droppedEvents, 'ii.runtime.capture.incomplete': incompleteCapture,
    },
  });
}

function buildSpan(ids: TraceIdentifiers, { key, name, startTime, endTime, parentKey, kind = INTERNAL_SPAN_KIND, statusCode, fields }: TimedSpan) {
  return {
    traceId: ids.traceId, spanId: ids.spanId(key),
    ...(key === ROOT_SPAN ? {} : { parentSpanId: ids.spanId(parentKey) }),
    name, kind, startTimeUnixNano: nanos(startTime), endTimeUnixNano: nanos(endTime < startTime ? startTime : endTime),
    attributes: attributes(fields), status: { code: statusCode },
  };
}

type FinishedRun = RunJournalSummary & { finishedAt: string; durationMs: number };

function completedRunMetrics(run: FinishedRun, events: RunJournalEvent[], modelProvider: string) {
  const metrics = [];
  const observations = events.filter(event => event.type === 'model.request.completed').map(event => event.data);
  const model = attributes({ 'gen_ai.provider.name': modelProvider, 'gen_ai.operation.name': 'chat', 'gen_ai.request.model': run.harness?.model });
  const durations = observations.flatMap(event => typeof event.durationMs === 'number' && Number.isFinite(event.durationMs) ? [event.durationMs / 1000] : []);
  const tokens = ([['input', 'inputTokens'], ['output', 'outputTokens']] as const).flatMap(([direction, counter]) => {
    const values = observations.map(event => usageCounters(event)?.[counter])
      .filter((value): value is number => typeof value === 'number' && Number.isSafeInteger(value));
    return values.length ? [histogramPoint(run, [...model, attribute('gen_ai.token.type', direction)], values, tokenBuckets)] : [];
  });
  if (durations.length) metrics.push(histogram('gen_ai.client.operation.duration', 's', [histogramPoint(run, model, durations, durationBuckets)]));
  if (tokens.length) metrics.push(histogram('gen_ai.client.token.usage', '{token}', tokens));
  metrics.push(histogram('ii.runtime.run.duration', 's', [
    histogramPoint(run, [attribute('ii.runtime.run.status', run.status)], [run.durationMs / 1000], durationBuckets),
  ]));
  return metrics;
}

function histogram(name: string, unit: string, dataPoints: ReturnType<typeof histogramPoint>[]) {
  return { name, unit, histogram: { aggregationTemporality: 1, dataPoints } };
}

function histogramPoint(run: FinishedRun, attributes: OtlpAttribute[], values: number[], explicitBounds: number[]) {
  const buckets = Array(explicitBounds.length + 1).fill(0);
  for (const value of values) {
    const index = explicitBounds.findIndex(bound => value <= bound);
    const bucket = index === -1 ? explicitBounds.length : index;
    buckets[bucket] = (buckets[bucket] ?? 0) + 1;
  }
  return {
    startTimeUnixNano: nanos(run.startedAt), timeUnixNano: nanos(run.finishedAt), attributes,
    count: String(values.length), sum: values.reduce((sum, value) => sum + value, 0), min: Math.min(...values), max: Math.max(...values),
    explicitBounds, bucketCounts: buckets.map(String),
  };
}

function modelUsage(data: EventData, model: string | undefined, modelProvider: string): EventData {
  const usage = usageCounters(data);
  return {
    'gen_ai.provider.name': modelProvider, 'gen_ai.operation.name': 'chat', 'gen_ai.request.model': data.model ?? model,
    'gen_ai.usage.input_tokens': usage?.inputTokens, 'gen_ai.usage.output_tokens': usage?.outputTokens,
    'gen_ai.usage.cache_read.input_tokens': usage?.cachedInputTokens,
    'ii.runtime.usage.reasoning_tokens': usage?.reasoningTokens,
  };
}

function usageCounters(data: EventData): EventData | undefined {
  return data.usage && typeof data.usage === 'object' ? data.usage as EventData : undefined;
}

function resource(run: RunJournalSummary, harnessName: string) {
  // A distinct producer per launcher keeps concurrent delta intervals from overlapping on one stream.
  return { attributes: attributes({ 'service.name': 'ii-agent-runtime', 'ii.runtime.harness': harnessName,
    'ii.runtime.harness.version': run.harness?.version, 'service.instance.id': run.runId.slice(14) }) };
}

function traceIdentifiers(run: RunJournalSummary) {
  const hash = (value: string, length: number) => createHash('sha256').update(value).digest('hex').slice(0, length);
  return {
    traceId: hash(run.runId, 32),
    spanId: (key = ROOT_SPAN) => hash(`${run.runId}:${key}`, 16),
  };
}

function observedAt(event: RunJournalEvent) {
  const timestamp = event.data.observedAt;
  return typeof timestamp === 'string' && Number.isFinite(Date.parse(timestamp)) ? timestamp : event.timestamp;
}

function nanos(timestamp: string) {
  return String(BigInt(Date.parse(timestamp)) * 1_000_000n);
}

type OtlpAttribute = ReturnType<typeof attribute>;

function attributes(values: EventData) {
  return Object.entries(values).filter(([, value]) => value != null).map(([key, value]) => attribute(key, value));
}

function attribute(key: string, value: unknown) {
  if (typeof value === 'number') return { key, value: { intValue: String(value) } };
  if (typeof value === 'boolean') return { key, value: { boolValue: value } };
  return { key, value: { stringValue: String(value) } };
}
