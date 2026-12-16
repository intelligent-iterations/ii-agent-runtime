import type { PreflightReport } from '../permissions/tool-preflight.js';
import type { ExecutionPlacement, ToolSessionContext } from '../telemetry/run-context.js';
import type { RunJournalRecord, RunJournalSummary } from '../telemetry/run-journal.js';

/**
 * Checks what a journal holds before the console relies on it. A journal is a file that its owner, an application or a
 * damaged disk can change. What the SDK accepts from a plain JavaScript application still shows.
 */
type Shape = (value: unknown) => boolean;

const text: Shape = value => typeof value === 'string';
const number: Shape = value => typeof value === 'number' && Number.isFinite(value);
const time: Shape = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
const oneOf = (...allowed: string[]): Shape => value => typeof value === 'string' && allowed.includes(value);
const scalar: Shape = value => text(value) || number(value) || typeof value === 'boolean';
const listOf = (item: Shape): Shape => value => Array.isArray(value) && value.every(item);
const optional = (shape: Shape): Shape => value => value === undefined || shape(value);
const present: Shape = value => value !== undefined && value !== null;
const object: Shape = value => !!value && typeof value === 'object' && !Array.isArray(value);
const valuesOf = (item: Shape): Shape => value => object(value) && Object.values(value as object).every(item);
const fields = (shapes: Record<string, Shape>): Shape => value =>
  object(value) && Object.entries(shapes).every(([name, shape]) => shape((value as Record<string, unknown>)[name]));

const summary = fields({
  runtime: text, configurationDigest: text, startedAt: time, finishedAt: optional(time), durationMs: optional(number), droppedEvents: optional(number),
  status: oneOf('started', 'ended', 'succeeded', 'failed', 'denied', 'cancelled'),
});
const worker = fields({ image: text, cpu: number, memoryMiB: number, timeoutSeconds: number });
const limits = fields({ maxModelRequests: optional(number), maxModelCostMicrousdPerRun: optional(number) });
const toolSession = fields({
  subject: text,
  tools: listOf(fields({ name: text, provider: text, operation: text, description: text, resourceFields: listOf(text), inputSchema: object })),
  grants: listOf(fields({ subject: text, tool: text, resources: valuesOf(listOf(scalar)), arguments: valuesOf(listOf(scalar)) })),
  credentials: listOf(fields({ provider: text, resource: text, key: text, assignment: text })),
});
const preflight = fields({
  configurationDigest: text, evaluatedAt: number, coverage: oneOf('partial', 'supported-checks-complete'),
  checks: listOf(fields({
    id: text, provider: optional(text), summary: text, status: oneOf('finding', 'clear', 'unknown', 'not-applicable'), severity: oneOf('info', 'warning', 'high'),
    tools: listOf(text), path: listOf(present), limitations: listOf(present), evidence: listOf(object),
  })),
});
const placement = fields({ hosting: text, isolation: optional(text), location: optional(text), host: optional(text) });

const MAX_DEPTH = 200;

/**
 * The run as the console shows it, or undefined when it cannot be shown. The SDK keeps the harness and worker an
 * application names as they are, so an incomplete one loses only what is missing, not the run.
 */
export function checkedRecord({ run, ...rest }: RunJournalRecord): RunJournalRecord | undefined {
  if (!summary(run) || !isShallow([run, rest.events])) return undefined;
  const { harness, worker: ran, limits: allowed, ...core } = run;
  return { ...rest, run: { ...core, ...(object(harness) ? { harness: describedHarness(harness!) } : {}),
    ...(worker(ran) ? { worker: ran! } : {}), ...(limits(allowed) ? { limits: allowed! } : {}) } };
}

function describedHarness({ name, version, model }: NonNullable<RunJournalSummary['harness']>): NonNullable<RunJournalSummary['harness']> {
  return { ...(text(name) ? { name: name! } : {}), version: scalar(version) ? String(version) : '', model: scalar(model) ? String(model) : 'model not recorded' };
}

/** Whether the value is nested no deeper than any real record, so nothing that walks it later can run out of stack. */
function isShallow(value: unknown): boolean {
  let level: unknown[] = [value];
  for (let depth = 0; level.length; depth++) {
    if (depth > MAX_DEPTH) return false;
    level = level.flatMap(item => item && typeof item === 'object' ? Object.values(item) : []);
  }
  return true;
}

export function isToolSession(value: unknown): value is ToolSessionContext {
  return toolSession(value);
}

export function isPreflightReport(value: unknown): value is PreflightReport {
  return preflight(value);
}

export function isPlacement(value: unknown): value is ExecutionPlacement {
  return placement(value);
}

export function isTextList(value: unknown): value is readonly string[] {
  return listOf(text)(value);
}
