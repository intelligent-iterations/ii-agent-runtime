import { toolCredentialReferences, type ToolGrant, type ToolSession } from '../permissions/tool-session.js';
import type { CredentialBinding } from '../permissions/credential-bindings.js';
import type { PreflightReport } from '../permissions/tool-preflight.js';
import { recordEvent } from './current-run.js';
import type { RunJournal } from './run-journal.js';

/**
 * Standard run-context events. Any SDK caller can record them in a run journal so that journal readers,
 * such as the local console, can show what a run was allowed to do and where it ran.
 * Every event carries references and declared scopes only: never credential values, prompts or tool results.
 */
export const runContextEvents = Object.freeze({
  toolSession: 'tools.admitted',
  preflight: 'preflight.completed',
  admissionDenied: 'admission.denied',
  placement: 'deployment.target',
});

/** Anything that keeps run events; a run journal is one. `preflightTools` records into it through its `record` option. */
export type RunContextRecorder = Pick<RunJournal, 'record'>;

const source = 'runtime';
const label = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,255}$/;

export interface ToolSessionContext {
  subject: string;
  tools: { name: string; provider: string; operation: string; description: string; resourceFields: readonly string[];
    inputSchema: Readonly<Record<string, unknown>> }[];
  grants: readonly ToolGrant[];
  credentials: readonly CredentialBinding[];
  /** The preflight checks admission required; checks left out were advisory. Absent when recorded outside admission. */
  requiredChecks?: readonly string[];
}

/** Why admission refused a tool session: unmet required checks, or a report that is stale or for another configuration. */
export interface AdmissionDenial {
  reason: 'PREFLIGHT_REQUIREMENT_UNMET' | 'PREFLIGHT_STALE_OR_CHANGED';
  failedChecks: readonly string[];
}

/** Where the worker ran: the explicit hosting selection and its container isolation. */
export interface ExecutionPlacement {
  hosting: string;
  isolation: string;
  location?: string;
  host?: string;
}

/**
 * Records the admitted subject, its tool descriptors, grants and credential references.
 * `admitToolSession` calls this, with the required checks, for a report made with a `record` destination.
 */
export function recordToolSession(journal: RunContextRecorder | undefined, session: Pick<ToolSession, 'subject' | 'tools' | 'grants'>,
  admission?: { requiredChecks: readonly string[] }): void {
  if (!journal) return;
  const context = { ...toolSessionContext(session), ...(admission ? { requiredChecks: [...admission.requiredChecks] } : {}) };
  recordEvent(journal, source, runContextEvents.toolSession, context as unknown as Record<string, unknown>);
}

/** Records a preflight report exactly as the runtime produced it. `preflightTools` calls this for its `record` destination. */
export function recordPreflightReport(journal: RunContextRecorder | undefined, report: PreflightReport): void {
  if (!journal) return;
  recordEvent(journal, source, runContextEvents.preflight, JSON.parse(JSON.stringify(report)));
}

/**
 * Records that admission refused the tool session: the session it was asked to admit, the reason and the checks that failed.
 * `admitToolSession` calls this for a report made with a `record` destination.
 */
export function recordAdmissionDenied(journal: RunContextRecorder | undefined, session: Pick<ToolSession, 'subject' | 'tools' | 'grants'>,
  denial: AdmissionDenial): void {
  if (!journal) return;
  const context = { ...toolSessionContext(session), reason: denial.reason, failedChecks: [...denial.failedChecks] };
  recordEvent(journal, source, runContextEvents.admissionDenied, context as unknown as Record<string, unknown>);
}

const placements = new WeakMap<RunContextRecorder, Readonly<Record<string, string>>>();

/**
 * Records where a worker runs. The SDK's execution targets do this themselves, so an application needs it only for a
 * worker it starts another way. Unrecognized labels are dropped, and a placement the run already has is not repeated.
 */
export function recordExecutionPlacement(journal: RunContextRecorder | undefined, placement: ExecutionPlacement): void {
  if (!journal) return;
  const entries = Object.entries(placement).filter(([, value]) => typeof value === 'string' && label.test(value));
  const known = placements.get(journal);
  if (known && entries.every(([field, value]) => known[field] === value)) return;
  placements.set(journal, Object.fromEntries(entries));
  recordEvent(journal, source, runContextEvents.placement, Object.fromEntries(entries));
}

export function hasPlacement(journal: RunContextRecorder): boolean {
  return placements.has(journal);
}

function toolSessionContext(session: Pick<ToolSession, 'subject' | 'tools' | 'grants'>): ToolSessionContext {
  return {
    subject: session.subject,
    tools: session.tools.map(({ name, provider, operation, description, resourceFields, inputSchema }) =>
      ({ name, provider, operation, description, resourceFields, inputSchema })),
    grants: session.grants,
    credentials: credentialReferences(session),
  };
}

/** Tools defined outside this SDK instance have no binding to report; their references are omitted. */
function credentialReferences(session: Pick<ToolSession, 'tools'>): readonly CredentialBinding[] {
  try { return toolCredentialReferences(session.tools); } catch { return []; }
}
