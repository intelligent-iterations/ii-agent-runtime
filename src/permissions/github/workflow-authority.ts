import type { PreflightEvidence } from '../tool-preflight.js';
import type { ToolConstraints } from '../tool-session.js';
import type { WorkflowIdentityReference } from '../workflow-identities.js';
import type { WorkflowJobSignal } from './workflow-inputs.js';

/** A cloud identity that a workflow job requests, exactly as written in the workflow. */
export interface WorkflowIdentityRequest {
  provider: string;
  /** Resolved identity reference, such as an IAM role ARN or a service account email. */
  identity: string;
  region?: string;
  /** Identity federation resource the job's OIDC token is exchanged with, when the workflow resolves it. */
  federation?: string;
  repository: string;
  branch: string;
  workflow: string;
  /** True when the job obtains the identity with an OIDC token rather than stored keys. */
  oidc: boolean;
  /** GitHub's default OIDC subject for this job, when it can be determined from the workflow. */
  oidcSubject?: string;
}
export interface WorkflowIdentityAuthority { provider: string; operation: string; resources: ToolConstraints }
/** Trusted provider-adapter result. The GitHub check reports it; it does not evaluate provider policy itself. */
export interface WorkflowIdentityAssessment {
  identity: string;
  /** Whether the identity's trust policy admits this job's OIDC subject. */
  trust: 'admits' | 'excludes' | 'unknown';
  /** Authority confirmed by the provider's own policy evaluation. */
  potentialAuthority: readonly WorkflowIdentityAuthority[];
  /** Exact allow statements read from attached policies but not confirmed by provider evaluation. */
  declaredAuthority: readonly WorkflowIdentityAuthority[];
  evidence: readonly PreflightEvidence[];
  limitations: readonly string[];
}
export type WorkflowIdentityAssessor = (request: WorkflowIdentityRequest, signal: AbortSignal) => Promise<WorkflowIdentityAssessment>;
/** One assessor for every provider, or one per provider name; providers without one are reported as not assessed. */
export type WorkflowIdentityAssessors = WorkflowIdentityAssessor | Readonly<Partial<Record<string, WorkflowIdentityAssessor>>>;

const MAX_IDENTITY_ASSESSMENTS = 8;
const MAX_AUTHORITY_LINES = 8;

export interface WorkflowSignal extends WorkflowJobSignal {
  repository: string;
  branch: string;
  /** The job's full reference: `OWNER/REPO@BRANCH:FILE#JOB`. */
  workflow: string;
  /** The workflow file's path in the repository. */
  file: string;
}
export type WorkflowIdentityAssessments = ReadonlyMap<string, WorkflowIdentityAssessment | undefined>;

const workflowSubject = (workflowSignal: WorkflowSignal) => workflowSignal.environment === null ? undefined : workflowSignal.environment
  ? `repo:${workflowSignal.repository}:environment:${workflowSignal.environment}` : `repo:${workflowSignal.repository}:ref:refs/heads/${workflowSignal.branch}`;
const identityKey = (workflowSignal: WorkflowSignal, reference: WorkflowIdentityReference) =>
  [reference.provider, reference.identity, reference.federation ?? '', workflowSubject(workflowSignal) ?? '', reference.oidc].join('\n');

interface IdentityEvidence {
  assessments: Map<string, WorkflowIdentityAssessment | undefined>;
  limitations: string[];
  evidence: PreflightEvidence[];
}
interface IdentitySource {
  item: WorkflowSignal;
  reference: WorkflowIdentityReference;
}
interface AssessmentContext {
  assessorFor(provider: string): WorkflowIdentityAssessor | undefined;
  signal: AbortSignal;
}

export async function assessWorkflowIdentities(reported: readonly WorkflowSignal[],
  assessorFor: AssessmentContext['assessorFor'], signal: AbortSignal): Promise<IdentityEvidence> {
  const identityEvidence: IdentityEvidence = { assessments: new Map(), evidence: [], limitations: [] };
  for (const item of reported) {
    for (const reference of item.identities) await collectIdentity({ item, reference }, identityEvidence, { assessorFor, signal });
  }
  return identityEvidence;
}

async function collectIdentity({ item, reference }: IdentitySource, identityEvidence: IdentityEvidence, context: AssessmentContext): Promise<void> {
  if (!reference.identity) {
    identityEvidence.limitations.push(unresolvedIdentity(item, reference));
    return;
  }
  if (reference.alternatives)
    identityEvidence.limitations.push(`${item.workflow} can request ${reference.alternatives} ${reference.provider} identities on refs/heads/${item.branch}, depending on workflow expressions; each is listed.`);
  const key = identityKey(item, reference);
  if (identityEvidence.assessments.has(key)) return;

  const assess = context.assessorFor(reference.provider);
  const request = identityRequest(item, reference, reference.identity);
  const outcome = await observedIdentity(request, { assess, signal: context.signal, count: identityEvidence.assessments.size });
  identityEvidence.assessments.set(key, outcome.assessment);
  if (outcome.limitation) identityEvidence.limitations.push(outcome.limitation);
  if (outcome.evidence) identityEvidence.evidence.push(...outcome.evidence);
  if (outcome.limitations) identityEvidence.limitations.push(...outcome.limitations);
}

function unresolvedIdentity(workflowSignal: WorkflowSignal, reference: WorkflowIdentityReference): string {
  if (reference.staticKey)
    return `${workflowSignal.workflow} uses a long-lived ${reference.provider} key from ${reference.staticKey}. A stored key is not bound to this repository, branch or workflow, and the workflow does not establish whose key it is.`;
  return `${workflowSignal.workflow} requests ${reference.provider} credentials from a value this check cannot resolve.`;
}

function identityRequest(workflowSignal: WorkflowSignal, reference: WorkflowIdentityReference, identity: string): WorkflowIdentityRequest {
  const subject = workflowSubject(workflowSignal);
  return { provider: reference.provider, identity, repository: workflowSignal.repository, branch: workflowSignal.branch, workflow: workflowSignal.workflow,
    oidc: reference.oidc, ...(reference.region ? { region: reference.region } : {}),
    ...(reference.federation ? { federation: reference.federation } : {}), ...(subject ? { oidcSubject: subject } : {}) };
}

async function observedIdentity(request: WorkflowIdentityRequest, { assess, signal, count }: {
  assess: WorkflowIdentityAssessor | undefined; signal: AbortSignal; count: number;
}): Promise<{ assessment?: WorkflowIdentityAssessment; limitation?: string; evidence?: PreflightEvidence[]; limitations?: string[] }> {
  if (!assess) return { limitation: `No workflow identity adapter was configured for ${request.provider}; its cloud authority is not assessed.` };
  if (count >= MAX_IDENTITY_ASSESSMENTS) return { limitation: 'Workflow identity assessment limit reached.' };
  try {
    const assessment = await assess(request, signal);
    if (!validAssessment(assessment, request.identity))
      return { limitation: `The ${request.provider} identity adapter returned an invalid result.` };
    return { assessment, evidence: assessment.evidence.filter(validEvidence),
      limitations: assessment.limitations.filter(entry => typeof entry === 'string') };
  } catch {
    // Keep raw provider errors out of the report.
    return { limitation: `The ${request.provider} identity assessment failed.` };
  }
}

function validAssessment(identityAssessment: WorkflowIdentityAssessment, identity: string): boolean {
  return !!identityAssessment && identityAssessment.identity === identity && ['admits', 'excludes', 'unknown'].includes(identityAssessment.trust)
    && Array.isArray(identityAssessment.potentialAuthority) && Array.isArray(identityAssessment.declaredAuthority)
    && Array.isArray(identityAssessment.evidence) && Array.isArray(identityAssessment.limitations);
}

function validEvidence(entry: PreflightEvidence): boolean {
  return typeof entry?.source === 'string' && !!entry.source && typeof entry.resource === 'string'
    && !!entry.resource && Number.isSafeInteger(entry.observedAt);
}

export function workflowIdentityAssessment(workflowSignal: WorkflowSignal, reference: WorkflowIdentityReference,
  assessments: WorkflowIdentityAssessments): WorkflowIdentityAssessment | undefined {
  return assessments.get(identityKey(workflowSignal, reference));
}

export function formatWorkflowIdentityPath(workflowSignal: WorkflowSignal, assessments: WorkflowIdentityAssessments): string[] {
  return workflowSignal.identities.flatMap(reference =>
    identityPath({ item: workflowSignal, reference }, workflowIdentityAssessment(workflowSignal, reference, assessments)));
}

function identityPath({ item, reference }: IdentitySource, identityAssessment: WorkflowIdentityAssessment | undefined): string[] {
  if (!reference.identity) return [reference.staticKey
    ? `uses a long-lived ${reference.provider} key from ${reference.staticKey} (identity unresolved)`
    : `requests ${reference.provider} credentials from ${reference.unresolved} (unresolved)`];
  const lines = [identityLine(reference)];
  if (!identityAssessment) return [...lines, 'identity authority not assessed'];
  lines.push(trustLine(reference.provider, identityAssessment.trust, workflowSubject(item)), ...authorityLines(identityAssessment));
  return lines;
}

function identityLine(reference: WorkflowIdentityReference): string {
  const region = reference.region ? ` in ${reference.region}` : '';
  const authentication = reference.oidc ? ' via OIDC' : ' with stored keys';
  const federation = reference.federation ? ` through ${reference.federation}` : '';
  return `assumes ${reference.provider} ${reference.identity}${region}${authentication}${federation}`;
}

function trustLine(provider: string, trust: WorkflowIdentityAssessment['trust'], subject: string | undefined): string {
  const policy = provider === 'gcp' ? 'service account binding' : 'trust policy';
  const subjectPolicy = provider === 'gcp' ? `${policy}s` : policy;
  if (trust === 'admits') return `${subjectPolicy} ${provider === 'gcp' ? 'admit' : 'admits'} ${subject}`;
  if (trust === 'excludes') return `${subjectPolicy} ${provider === 'gcp' ? 'do' : 'does'} not admit ${subject}`;
  return `${policy} result not established`;
}

function authorityLines(identityAssessment: WorkflowIdentityAssessment): string[] {
  const evaluated = new Set(identityAssessment.potentialAuthority.map(entry => authorityLine(entry, '')));
  const declared = identityAssessment.declaredAuthority.filter(entry => !evaluated.has(authorityLine(entry, '')));
  const authority = [...identityAssessment.potentialAuthority.map(entry => authorityLine(entry, 'provider-evaluated allow')),
    ...declared.map(entry => authorityLine(entry, 'declared in policy, not provider-evaluated'))];
  if (!authority.length) return ['no exact authority established'];
  const shown = authority.slice(0, MAX_AUTHORITY_LINES);
  if (authority.length > MAX_AUTHORITY_LINES) shown.push(`${authority.length - MAX_AUTHORITY_LINES} more authority entries`);
  return shown;
}

function authorityLine(entry: WorkflowIdentityAuthority, note: string): string {
  return `${entry.provider}:${entry.operation} ${Object.values(entry.resources).flat().join(', ')} (${note})`;
}
