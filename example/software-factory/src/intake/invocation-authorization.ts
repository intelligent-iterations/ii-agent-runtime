import { canonicalJson, digest } from '@intelligent-iterations/ii-agent-runtime/runtime';

export type InvocationPolicy =
  | { mode: 'authorized-author'; requiredCapability: string }
  | { mode: 'maintainer-approval'; requiredCapability: string; label: string }
  | { mode: 'any-author'; allowPublicContributors: true };

/** Facts supplied by a trusted provider adapter, never deserialized from task text. */
export interface InvocationEvidence {
  resource: string;
  event: 'submitted' | 'approved';
  subjectId: string;
  authorId: string;
  actorId: string;
  actorCapabilities: string[];
  rerun?: { actorId: string; capabilities: string[] };
  label?: string;
  currentLabels: string[];
  originalInputDigest: string;
  currentInputDigest: string;
  policyDigest: string;
  currentPolicyDigest: string;
  observedAt: number;
  open: boolean;
  runId: string;
  attempt: number;
}
export interface InvocationDecision {
  allowed: boolean;
  reason: string;
  evidenceDigest: string;
  policyDigest: string;
  runId: string;
  subjectId: string;
}

interface InvocationIdentity { target: string; now: number }
const digestPattern = /^sha256:[a-f0-9]{64}$/;

/** Fail closed on stale, mismatched or incomplete evidence. */
export function authorizeInvocation(policy: InvocationPolicy, evidence: InvocationEvidence, expected: InvocationIdentity): InvocationDecision {
  const reason = evidenceDenial(evidence, expected) ?? policyDenial(policy, evidence);
  return { allowed: reason === undefined, reason: reason ?? 'authorized',
    evidenceDigest: digest(canonicalJson(evidence)), policyDigest: evidence.currentPolicyDigest,
    runId: evidence.runId, subjectId: evidence.subjectId };
}

function evidenceDenial(evidence: InvocationEvidence, { target, now }: InvocationIdentity): string | undefined {
  if (!freshObservation(now, evidence.observedAt)) return 'evidence-stale';
  if (!completeIdentity(evidence)) return 'identity-missing';
  if (evidence.resource !== target) return 'resource-mismatch';
  if (!evidence.open) return 'subject-closed';
  if (!digestPattern.test(evidence.policyDigest) || evidence.policyDigest !== evidence.currentPolicyDigest) return 'policy-changed';
  if (!digestPattern.test(evidence.originalInputDigest) || evidence.originalInputDigest !== evidence.currentInputDigest) return 'input-changed';
  return rerunDenial(evidence);
}

function freshObservation(now: number, observedAt: number): boolean {
  return Number.isSafeInteger(now) && Number.isSafeInteger(observedAt) && now >= observedAt && now - observedAt <= 60_000;
}

function completeIdentity(evidence: InvocationEvidence): boolean {
  return !!evidence.actorId && !!evidence.authorId && !!evidence.subjectId && !!evidence.runId
    && Number.isSafeInteger(evidence.attempt) && evidence.attempt >= 1;
}

function rerunDenial({ attempt, rerun }: InvocationEvidence): string | undefined {
  if (attempt > 1) {
    if (!rerun?.actorId || !rerun.capabilities.includes('invocation:rerun')) return 'rerun-denied';
  } else if (rerun) {
    return 'unexpected-rerun';
  }
}

function policyDenial(policy: InvocationPolicy, evidence: InvocationEvidence): string | undefined {
  switch (policy.mode) {
    case 'authorized-author':
      if (!policy.requiredCapability || !submittedByAuthor(evidence)) return 'author-event-required';
      return evidence.actorCapabilities.includes(policy.requiredCapability) ? undefined : 'author-denied';
    case 'maintainer-approval':
      return approvalDenial(policy, evidence);
    case 'any-author':
      if (policy.allowPublicContributors !== true || !submittedByAuthor(evidence)) return 'public-submission-required';
      return;
    default:
      return 'unknown-policy';
  }
}

function submittedByAuthor(evidence: InvocationEvidence): boolean {
  return evidence.event === 'submitted' && evidence.actorId === evidence.authorId;
}

function approvalDenial(policy: Extract<InvocationPolicy, { mode: 'maintainer-approval' }>, evidence: InvocationEvidence): string | undefined {
  if (!policy.requiredCapability || !policy.label || evidence.event !== 'approved'
      || evidence.label !== policy.label || !evidence.currentLabels.includes(policy.label)) return 'approval-required';
  if (!evidence.actorCapabilities.includes(policy.requiredCapability)) return 'approver-denied';
}
