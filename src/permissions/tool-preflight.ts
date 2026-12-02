import { createHash } from 'node:crypto';
import { canonicalJson } from '../configuration/configuration-json.js';
import { ToolError, toolSnapshot, toolCredentialReferences, type ToolDefinition, type ToolGrant, type ToolSession } from './tool-session.js';
import { inspectProvider } from './preflight-inspection.js';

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

interface PreflightOptions {
  inspectors: readonly PreflightInspector[];
  signal: AbortSignal;
  maxAgeMs?: number;
  timeoutMs?: number;
}

/** Read-only assessment before launch. No key scope enumeration or escalation attempts. */
export async function preflightTools(session: ToolSession, preflightOptions: PreflightOptions): Promise<PreflightReport> {
  const now = Date.now();
  const { maxAge, signal } = inspectionContext(preflightOptions);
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
  return report;
}

function inspectionContext(preflightOptions: PreflightOptions): { maxAge: number; signal: AbortSignal } {
  const maxAge = preflightOptions.maxAgeMs ?? 300_000;
  const timeout = preflightOptions.timeoutMs ?? 30_000;
  if (!validDuration(maxAge, 3_600_000) || !validDuration(timeout, 120_000)
      || !(preflightOptions.signal instanceof AbortSignal) || preflightOptions.signal.aborted)
    throw new ToolError('PREFLIGHT_INVALID_CONTEXT');
  return { maxAge, signal: AbortSignal.any([preflightOptions.signal, AbortSignal.timeout(timeout)]) };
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

const admitted = new WeakMap<ToolSession, { digest: string; expiresAt: number }>();
/** Mandatory checks cannot be waived by severity. Advisory findings remain in the report. */
export function admitToolSession(session: ToolSession, report: PreflightReport,
  requiredChecks: readonly string[] = report.checks.map(check => check.id)): ToolSession {
  const digest = toolConfigurationDigest(session);
  if (!reports.has(report) || report.configurationDigest !== digest || !Number.isFinite(report.expiresAt) || report.expiresAt <= Date.now() ||
      report.evaluatedAt > Date.now()) throw new ToolError('PREFLIGHT_STALE_OR_CHANGED');
  const failed = requiredChecks.filter(id => {
    const check = report.checks.find(item => item.id === id);
    return !check || !['clear', 'not-applicable'].includes(check.status);
  });
  if (failed.length) throw new PreflightAdmissionError(report, Object.freeze(failed));
  admitted.set(session, { digest, expiresAt: report.expiresAt });
  return session;
}
/** Admission is checked immediately before opening the gateway, not inside the agent. */
export function assertToolSessionAdmitted(session: ToolSession): void {
  const receipt = admitted.get(session);
  if (!receipt || receipt.expiresAt <= Date.now() || receipt.digest !== toolConfigurationDigest(session)) throw new ToolError('PREFLIGHT_REQUIRED');
}
