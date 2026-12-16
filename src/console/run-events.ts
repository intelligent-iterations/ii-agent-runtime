import { validAuthorityGraph } from '../permissions/authority-graph.js';
import type { PreflightReport } from '../permissions/tool-preflight.js';
import { runContextEvents, type ExecutionPlacement, type ToolSessionContext } from '../telemetry/run-context.js';
import type { RunJournalEvent, RunJournalRecord } from '../telemetry/run-journal.js';
import { isPlacement, isPreflightReport, isTextList, isToolSession } from './journal-shapes.js';
import { deploymentSteps, type DeploymentStep } from './run-deployment.js';

/**
 * Interprets a run journal through SDK conventions only: run-context events, `tool.*` decisions,
 * `model.*` usage, and `*.started`/`*.completed` pairs. Unknown events still appear on the timeline.
 */
export type ToolVerdict = 'allowed' | 'refused' | 'failed' | 'pending';

export interface ToolCall {
  callId?: string;
  tool: string;
  verdict: ToolVerdict;
  status?: number;
  durationMs?: number;
  offsetMs: number;
  target: Record<string, string>;
}

export interface UsageTotals {
  modelRequests: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  reservedMicrousd?: number;
}

/** One subject's admission in a run: the session it asked for, the preflight report recorded just before, and the decision. */
export interface SessionAdmission {
  session: ToolSessionContext;
  admission: 'admitted' | 'refused';
  preflight?: PreflightReport;
  checks?: { required?: readonly string[]; failed?: readonly string[] };
}

export interface RunInsight {
  /** The latest recorded session. A run with several agents, such as a planner and a coder, has one per subject in `sessions`. */
  toolSession?: ToolSessionContext;
  /** Every subject admitted or refused in the run, latest per subject, in the order they were first decided. */
  sessions: SessionAdmission[];
  preflight?: PreflightReport;
  placement?: ExecutionPlacement;
  /** How the worker's machine was prepared and removed, when the execution target recorded it. */
  deployment: DeploymentStep[];
  toolCalls: ToolCall[];
  usage: UsageTotals;
  /**
   * Whether the tool session passed admission. Refused when the run was denied or admission recorded a refusal; admitted when
   * admission recorded the session, or the agent started or a tool or model call reached the gateway, which only happens after
   * admission; otherwise the journal does not say.
   */
  admission: 'admitted' | 'refused' | 'unknown';
  /** What admission recorded: the checks it required (`tools.admitted`), or the checks that refused it (`admission.denied`). */
  admissionChecks?: { required?: readonly string[]; failed?: readonly string[] };
}

export interface TimelineEvent {
  index: number;
  offsetMs: number;
  timestamp: string;
  source: string;
  type: string;
  category: EventCategory;
  data: Record<string, unknown>;
}

export interface TimelineSpan {
  key: string;
  label: string;
  source: string;
  category: EventCategory;
  startMs: number;
  endMs: number;
  outcome: 'ok' | 'error' | 'open';
  startIndex: number;
  endIndex?: number;
}

export type EventCategory = 'permission' | 'tool' | 'model' | 'agent' | 'lifecycle' | 'other';

const contextTypes = new Set<string>(Object.values(runContextEvents));
const usageKeys = ['inputTokens', 'cachedInputTokens', 'outputTokens', 'reasoningTokens'] as const;
const failedEndings = ['.failed', '.refused', '.denied', '.error', '.cancelled'];
const completedEndings = ['.completed', '.finished', '.succeeded', ...failedEndings];
const pairingFields = ['callId', 'requestId', 'id', 'spanId'];
const scalarTarget = /^[\w .:/@-]{1,200}$/;

export function interpretRun(record: RunJournalRecord): RunInsight {
  const started = Date.parse(record.run.startedAt);
  const context = latestContext(record.events);
  return { ...context, sessions: sessionAdmissions(record.events), deployment: deploymentSteps(record), toolCalls: toolCalls(record.events, started), usage: usageTotals(record.events),
    ...admissionOf(record) };
}

/** Each session event closes the preflight recorded since the previous one, which is how `preflightTools` then `admitToolSession` record them. */
function sessionAdmissions(events: readonly RunJournalEvent[]): SessionAdmission[] {
  const bySubject = new Map<string, SessionAdmission>();
  let preflight: PreflightReport | undefined;
  for (const event of events) {
    if (event.source !== 'runtime') continue;
    if (event.type === runContextEvents.preflight && isPreflightReport(event.data)) preflight = readablePreflight(event.data);
    const refused = event.type === runContextEvents.admissionDenied;
    if ((!refused && event.type !== runContextEvents.toolSession) || !isToolSession(event.data)) continue;
    const listed = stringList(refused ? event.data.failedChecks : event.data.requiredChecks);
    const checks = listed ? { checks: refused ? { failed: listed } : { required: listed } } : {};
    bySubject.set(event.data.subject, { session: event.data, admission: refused ? 'refused' : 'admitted', ...(preflight ? { preflight } : {}), ...checks });
    preflight = undefined;
  }
  return [...bySubject.values()];
}

function stringList(value: unknown): readonly string[] | undefined {
  return isTextList(value) ? value : undefined;
}

function admissionOf({ run, events }: RunJournalRecord): Pick<RunInsight, 'admission' | 'admissionChecks'> {
  const latest = (type: string) => [...events].reverse().find(event => event.source === 'runtime' && event.type === type)?.data;
  const denial = latest(runContextEvents.admissionDenied);
  if (run.status === 'denied' || denial) {
    const failed = stringList(denial?.failedChecks);
    return { admission: 'refused', ...(failed ? { admissionChecks: { failed } } : {}) };
  }
  const required = stringList(latest(runContextEvents.toolSession)?.requiredChecks);
  if (required) return { admission: 'admitted', admissionChecks: { required } };
  const reachedGateway = events.some(event => event.type === 'agent.started' || event.type === 'tool.started' || event.type.startsWith('model.request.'));
  return { admission: reachedGateway ? 'admitted' : 'unknown' };
}

export function categorize({ type }: Pick<RunJournalEvent, 'type'>): EventCategory {
  if (type === runContextEvents.placement) return 'lifecycle';
  if (contextTypes.has(type) || /^(preflight|admission|launch|budget|grant)\./.test(type) || /\.(refused|denied|authorized|admitted)$/.test(type)) return 'permission';
  if (type.startsWith('tool.') || type.includes('.tool.')) return 'tool';
  if (type.startsWith('model.') || type.startsWith('gateway.')) return 'model';
  if (/^(worker|cleanup|run|deployment|usage)\./.test(type)) return 'lifecycle';
  if (/^(agent|thread|item|turn|capture)\./.test(type)) return 'agent';
  return 'other';
}

/** Orders events by time and pairs operations that share a type prefix and an identifier. */
export function runTimeline(record: RunJournalRecord): { events: TimelineEvent[]; spans: TimelineSpan[] } {
  const started = Date.parse(record.run.startedAt);
  const events = record.events.map((event, index) => ({
    index, offsetMs: Math.max(0, Date.parse(event.timestamp) - started), timestamp: event.timestamp,
    source: event.source, type: event.type, category: categorize(event), data: event.data,
  }));
  const finishedMs = record.run.durationMs ?? Math.max(0, ...events.map(event => event.offsetMs));
  return { events, spans: pairSpans(events, finishedMs) };
}

/** Run-context events are the ones the SDK's recorders write, under the `runtime` source; an application's own events of the same name are not. */
function latestContext(events: readonly RunJournalEvent[]): Pick<RunInsight, 'toolSession' | 'preflight' | 'placement'> {
  const latest = (type: string) => [...events].reverse().find(event => event.source === 'runtime' && event.type === type)?.data;
  // A refused session is recorded with the access it asked for, so a denied run still shows what it requested.
  const toolSession = latest(runContextEvents.toolSession) ?? latest(runContextEvents.admissionDenied);
  const preflight = latest(runContextEvents.preflight);
  const placement = latest(runContextEvents.placement);
  return {
    ...(isToolSession(toolSession) ? { toolSession } : {}),
    ...(isPreflightReport(preflight) ? { preflight: readablePreflight(preflight) } : {}),
    ...(isPlacement(placement) ? { placement } : {}),
  };
}

function toolCalls(events: readonly RunJournalEvent[], started: number): ToolCall[] {
  const calls = new Map<string, ToolCall>();
  events.forEach((event, index) => {
    if (event.type !== 'tool.started' && event.type !== 'tool.completed') return;
    const key = typeof event.data.callId === 'string' ? event.data.callId : `index:${index}`;
    const call = calls.get(key) ?? { ...(typeof event.data.callId === 'string' ? { callId: event.data.callId } : {}),
      tool: String(event.data.tool ?? 'unknown'), verdict: 'pending' as ToolVerdict, offsetMs: Math.max(0, Date.parse(event.timestamp) - started), target: {} };
    Object.assign(call.target, targetFields(event.data));
    if (event.type === 'tool.completed') Object.assign(call, completion(event.data));
    calls.set(key, call);
  });
  return [...calls.values()];
}

function completion(data: Record<string, unknown>): Partial<ToolCall> {
  const verdict = ['allowed', 'refused', 'failed'].includes(String(data.verdict)) ? data.verdict as ToolVerdict : 'failed';
  return { verdict, ...(Number.isSafeInteger(data.status) ? { status: data.status as number } : {}),
    ...(Number.isSafeInteger(data.durationMs) ? { durationMs: data.durationMs as number } : {}) };
}

/** Scalar fields other than bookkeeping describe what the call targeted, such as a path or a resource name. */
function targetFields(data: Record<string, unknown>): Record<string, string> {
  const ignored = new Set(['callId', 'tool', 'verdict', 'status', 'durationMs']);
  return Object.fromEntries(Object.entries(data).filter(([key, value]) => !ignored.has(key) &&
    (typeof value === 'string' || typeof value === 'number') && scalarTarget.test(String(value))).map(([key, value]) => [key, String(value)]));
}

function usageTotals(events: readonly RunJournalEvent[]): UsageTotals {
  const reported = [...events].reverse().find(event => event.type === 'model.usage')?.data;
  if (reported) return {
    modelRequests: count(reported.generationRequests), ...tokens(reported.usage),
    ...(Number.isSafeInteger(reported.reservedMicrousd) ? { reservedMicrousd: reported.reservedMicrousd as number } : {}),
  };
  const completed = events.filter(event => event.type.startsWith('model.') && event.type.endsWith('.completed'));
  const totals = { modelRequests: completed.length, ...tokens(undefined) };
  for (const event of completed) for (const [key, value] of Object.entries(tokens(event.data.usage))) totals[key as typeof usageKeys[number]] += value;
  return totals;
}

function tokens(usage: unknown): Record<typeof usageKeys[number], number> {
  const values = (usage && typeof usage === 'object' ? usage : {}) as Record<string, unknown>;
  return Object.fromEntries(usageKeys.map(key => [key, count(values[key])])) as Record<typeof usageKeys[number], number>;
}

function count(value: unknown): number {
  return Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : 0;
}

function pairSpans(events: readonly TimelineEvent[], finishedMs: number): TimelineSpan[] {
  const open = new Map<string, TimelineSpan>();
  const spans: TimelineSpan[] = [];
  for (const event of events) {
    const key = spanKey(event);
    if (!key) continue;
    if (event.type.endsWith('.started')) {
      const span: TimelineSpan = { key, label: spanLabel(event), source: event.source, category: event.category,
        startMs: event.offsetMs, endMs: finishedMs, outcome: 'open', startIndex: event.index };
      open.set(key, span);
      spans.push(span);
    } else if (open.has(key)) {
      const span = open.get(key)!;
      Object.assign(span, { endMs: Math.max(event.offsetMs, span.startMs), endIndex: event.index, outcome: spanOutcome(event) });
      open.delete(key);
    }
  }
  return spans;
}

function spanKey(event: TimelineEvent): string | undefined {
  const ending = ['.started', ...completedEndings].find(suffix => event.type.endsWith(suffix));
  if (!ending) return undefined;
  const field = pairingFields.find(name => typeof event.data[name] === 'string' || Number.isSafeInteger(event.data[name]));
  const prefix = event.type.slice(0, -ending.length);
  return field ? `${event.source}:${prefix}:${String(event.data[field])}` : `${event.source}:${prefix}`;
}

function spanLabel(event: TimelineEvent): string {
  const prefix = event.type.replace(/\.started$/, '');
  const subject = ['tool', 'name', 'kind', 'model', 'agent', 'worker', 'repository'].map(key => event.data[key]).find(value => typeof value === 'string');
  return subject ? `${prefix} · ${subject}` : prefix;
}

function spanOutcome(event: TimelineEvent): TimelineSpan['outcome'] {
  if (failedEndings.some(suffix => event.type.endsWith(suffix))) return 'error';
  if (event.data.verdict === 'refused' || event.data.verdict === 'failed') return 'error';
  return 'ok';
}

/** A check's graph is drawn only if it holds together; its path still shows. An inspector may leave out the provider, which its check's ID starts with. */
function readablePreflight(report: PreflightReport): PreflightReport {
  return { ...report, checks: report.checks.map(check => {
    const { graph, ...rest } = check;
    const provider = check.provider ?? check.id.split('.')[0];
    return { ...rest, provider, ...(graph && validAuthorityGraph(graph) ? { graph } : {}) };
  }) };
}
