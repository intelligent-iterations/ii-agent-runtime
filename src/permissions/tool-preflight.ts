import { createHash } from 'node:crypto';
import { canonicalJson } from '../configuration/configuration-json.js';
import { ToolError, toolSnapshot, toolCredentialReferences, type ToolDefinition, type ToolGrant, type ToolSession } from './tool-session.js';
import type { AuthorityGraph } from './authority-graph.js';
import { inspectProvider } from './preflight-inspection.js';
import { openAutomaticRun } from '../telemetry/automatic-run.js';
import { chosenRecorder, hasEnded } from '../telemetry/current-run.js';
import { type AdmissionDenial, recordAdmissionDenied, recordPreflightReport, recordToolSession, type RunContextRecorder } from '../telemetry/run-context.js';

export interface PreflightEvidence {
  source: string;
  observedAt: number;
  /** Stable, non-secret resource reference; never raw credential contents. */
  resource: string;
}
export interface PreflightCheck {
  id: string;
  provider: string;
  status: 'finding' | 'clear' | 'unknown' | 'not-applicable';
  severity: 'info' | 'warning' | 'high';
  summary: string;
  tools: readonly string[];
  path: readonly string[];
  /** The same access as a graph, including what was cleared, when the inspector can draw one. */
  graph?: AuthorityGraph;
  evidence: readonly PreflightEvidence[];
  limitations: readonly string[];
}
export interface PreflightInput {
  subject: string;
  tools: readonly ToolDefinition[];
  grants: readonly ToolGrant[];
  now: number;
  signal: AbortSignal;
}
/** Provider-owned knowledge and collection. The sandbox never supplies this adapter or its evidence. */
export interface PreflightInspector {
  provider: string;
  checks: readonly string[];
  inspect(inspectionInput: PreflightInput): Promise<readonly PreflightCheck[]>;
}
export interface PreflightReport {
  configurationDigest: string;
  evaluatedAt: number;
  expiresAt: number;
  checks: readonly PreflightCheck[];
  coverage: 'partial' | 'supported-checks-complete';
  /** No report claims exhaustive provider or arbitrary-code analysis. */
  exhaustive: false;
}
export class PreflightAdmissionError extends ToolError {
  constructor(readonly report: PreflightReport, readonly failedChecks: readonly string[]) {
    super('PREFLIGHT_REQUIREMENT_UNMET');
  }
}
export const toolConfigurationDigest = (session: Pick<ToolSession, 'subject' | 'tools' | 'grants'>): string =>
  'sha256:' + createHash('sha256').update(canonicalJson({ subject: session.subject, tools: session.tools, grants: session.grants,
    credentials: toolCredentialReferences(session.tools) })).digest('hex');
const reports = new WeakSet<PreflightReport>();
// The recorder a report was produced with also receives the admission decision for that report.
const recorders = new WeakMap<PreflightReport, RunContextRecorder>();

interface PreflightOptions {
  inspectors: readonly PreflightInspector[];
  signal: AbortSignal;
  /**
   * Where the report and the admission decision are recorded. Left out, that is the run this happens in, or else the run
   * of the gateway that serves the session; a refusal outside any run gets a run of its own. `false` records nothing.
   */
  record?: RunContextRecorder | false | undefined;
  maxAgeMs?: number;
  timeoutMs?: number;
}

/** Read-only assessment before launch. No key scope enumeration or escalation attempts. */
export async function preflightTools(session: ToolSession, preflightOptions: PreflightOptions): Promise<PreflightReport> {
  const now = Date.now();
  const { maxAge, signal, recorder } = inspectionContext(preflightOptions);
  const inspectors = new Map(preflightOptions.inspectors.map(item => [item.provider, item]));
  if (inspectors.size !== preflightOptions.inspectors.length) throw new ToolError('PREFLIGHT_DUPLICATE_PROVIDER');
  // The configured providers and their declared check order determine report order.
  const inspectionInput: PreflightInput = Object.freeze({ subject: session.subject, tools: session.tools, grants: session.grants, now, signal });
  const checks: PreflightCheck[] = [];
  for (const provider of new Set(session.tools.map(tool => tool.provider))) {
    checks.push(...await inspectProvider({ provider, inspector: inspectors.get(provider) }, inspectionInput, maxAge));
  }
  const report = makeReport(session, checks, { now, maxAge });
  reports.add(report);
  if (recorder) {
    recorders.set(report, recorder);
    recordPreflightReport(recorder, report);
  }
  return report;
}

function inspectionContext(preflightOptions: PreflightOptions): { maxAge: number; signal: AbortSignal; recorder: RunContextRecorder | undefined } {
  const { record } = preflightOptions;
  const maxAge = preflightOptions.maxAgeMs ?? 300_000;
  const timeout = preflightOptions.timeoutMs ?? 30_000;
  if (!validDuration(maxAge, 3_600_000) || !validDuration(timeout, 120_000)
      || (record !== undefined && record !== false && typeof record?.record !== 'function')
      || !(preflightOptions.signal instanceof AbortSignal) || preflightOptions.signal.aborted)
    throw new ToolError('PREFLIGHT_INVALID_CONTEXT');
  return { maxAge, signal: AbortSignal.any([preflightOptions.signal, AbortSignal.timeout(timeout)]), recorder: chosenRecorder(record) };
}

function validDuration(durationMs: number, maximum: number): boolean {
  return Number.isSafeInteger(durationMs) && durationMs >= 1 && durationMs <= maximum;
}

function makeReport(session: ToolSession, checks: PreflightCheck[], { now, maxAge }: { now: number; maxAge: number }): PreflightReport {
  const observations = checks.flatMap(check => check.evidence.map(item => item.observedAt)).filter(Number.isSafeInteger);
  return toolSnapshot({ configurationDigest: toolConfigurationDigest(session), evaluatedAt: Date.now(),
    expiresAt: Math.min(now + maxAge, ...observations.map(time => time + maxAge)), checks,
    coverage: checks.some(check => check.status === 'unknown') ? 'partial' : 'supported-checks-complete', exhaustive: false });
}

interface Admission {
  digest: string;
  expiresAt: number;
  report: PreflightReport;
  requiredChecks: readonly string[];
  /** Where the admission is on record. Undefined until a run takes it. */
  recorder: RunContextRecorder | undefined;
}
const admitted = new WeakMap<ToolSession, Admission>();
/**
 * Mandatory checks cannot be waived by severity. Advisory findings remain in the report.
 * The decision is recorded where the report was: the admitted session and its required checks, or the refusal and why.
 */
export function admitToolSession(session: ToolSession, report: PreflightReport,
  requiredChecks: readonly string[] = report.checks.map(check => check.id)): ToolSession {
  const recorder = recorders.get(report);
  const digest = toolConfigurationDigest(session);
  if (!reports.has(report) || report.configurationDigest !== digest || !Number.isFinite(report.expiresAt) || report.expiresAt <= Date.now() ||
      report.evaluatedAt > Date.now()) {
    recordRefusal(session, report, { reason: 'PREFLIGHT_STALE_OR_CHANGED', failedChecks: [] });
    throw new ToolError('PREFLIGHT_STALE_OR_CHANGED');
  }
  const failed = requiredChecks.filter(id => {
    const check = report.checks.find(item => item.id === id);
    return !check || !['clear', 'not-applicable'].includes(check.status);
  });
  if (failed.length) {
    recordRefusal(session, report, { reason: 'PREFLIGHT_REQUIREMENT_UNMET', failedChecks: failed });
    throw new PreflightAdmissionError(report, Object.freeze(failed));
  }
  admitted.set(session, { digest, expiresAt: report.expiresAt, report, requiredChecks: [...requiredChecks], recorder });
  recordToolSession(recorder, session, { requiredChecks });
  return session;
}
/** A refusal ends the work it was for, so one that happened outside any run is a whole run: what was asked, found and refused. */
function recordRefusal(session: ToolSession, report: PreflightReport, denial: AdmissionDenial): void {
  const recorder = recorders.get(report);
  if (recorder) return recordAdmissionDenied(recorder, session, denial);
  const run = openAutomaticRun({ metadata: { runtime: session.subject }, configuration: { configurationDigest: toolConfigurationDigest(session) } });
  if (!run) return;
  if (reports.has(report)) recordPreflightReport(run.recorder, report);
  recordAdmissionDenied(run.recorder, session, denial);
  run.finish('denied');
}
/** The run that has the session's admission on record, if one does. */
export function admissionRecorder(session: ToolSession): RunContextRecorder | undefined {
  return admitted.get(session)?.recorder;
}
/** Puts an admission on the record of the run that uses the session, when it happened outside any run or in one that is over. */
export function recordAdmission(session: ToolSession, recorder: RunContextRecorder): void {
  const admission = admitted.get(session);
  if (!admission || admission.recorder && !hasEnded(admission.recorder)) return;
  admission.recorder = recorder;
  recordPreflightReport(recorder, admission.report);
  recordToolSession(recorder, session, { requiredChecks: admission.requiredChecks });
}
/** Admission is checked immediately before opening the gateway, not inside the agent. */
export function assertToolSessionAdmitted(session: ToolSession): void {
  const receipt = admitted.get(session);
  if (!receipt || receipt.expiresAt <= Date.now() || receipt.digest !== toolConfigurationDigest(session)) throw new ToolError('PREFLIGHT_REQUIRED');
}
