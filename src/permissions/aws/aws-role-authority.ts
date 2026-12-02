import type { AuthorityResource } from '../provider-inspectors.js';
import type { PreflightEvidence } from '../tool-preflight.js';
import { decodeIamDocument, iamStatements, strings } from './iam-policy-document.js';

/** Fixed IAM read/simulation calls supplied by the trusted AWS collector. */
export type AwsEvidenceRead = (args: string[]) => Promise<any>;
const MAX_POLICIES = 16;
const MAX_CANDIDATES = 32;

type Authority = NonNullable<AuthorityResource['potentialAuthority']>;
interface RoleEvidence {
  role: string;
  name: string;
  read: AwsEvidenceRead;
  documents: unknown[];
  evidence: PreflightEvidence[];
  limitations: string[];
}
interface PermissionCandidate { action: string; resource: string }
interface RoleAuthority {
  potentialAuthority: Authority;
  /** Exact Allow candidates read from role policies, before IAM evaluation. */
  declaredAuthority: Authority;
  evidence: PreflightEvidence[];
  limitations: string[];
}

/** Discover exact candidates from the reached role, then ask IAM to evaluate them. */
export async function awsRoleAuthority(role: string, read: AwsEvidenceRead): Promise<RoleAuthority> {
  const context: RoleEvidence = {
    role, read, name: role.split('/').at(-1)!, documents: [], evidence: [],
    limitations: [
      'IAM simulation is not live authorization; resource policies, RCPs, endpoint policies and execution context can change the outcome.',
      'Lambda update/invocation authority and code-signing restrictions remain unverified.',
    ],
  };
  try {
    await readInlinePolicies(context);
    await readAttachedPolicies(context);
  } catch {
    context.limitations.push('Some role policy reads failed; authority discovery is incomplete.');
  }

  const candidates = collectCandidates(context.documents, context.limitations);
  const potentialAuthority: Authority[number][] = [];
  for (const candidate of candidates) {
    if (await simulatePermission(context, candidate)) potentialAuthority.push(candidateAuthority(candidate));
  }
  return { potentialAuthority, declaredAuthority: candidates.map(candidateAuthority), evidence: context.evidence,
    limitations: [...new Set(context.limitations)] };
}

function observed(context: RoleEvidence, source: string, resource: string): void {
  context.evidence.push({ source, resource, observedAt: Date.now() });
}

async function readInlinePolicies(context: RoleEvidence): Promise<void> {
  const { name, read, role, documents, limitations } = context;
  const inline = await read(['iam', 'list-role-policies', '--role-name', name, '--no-paginate']);
  if (inline.IsTruncated) limitations.push('Inline role-policy listing is truncated.');
  for (const policy of strings(inline.PolicyNames).slice(0, MAX_POLICIES)) {
    if (!/^[\w+=,.@-]{1,128}$/.test(policy)) continue;
    const value = await read(['iam', 'get-role-policy', '--role-name', name, '--policy-name', policy]);
    documents.push(value.PolicyDocument);
    observed(context, 'aws:iam:GetRolePolicy', `${role}/${policy}`);
  }
}

async function readAttachedPolicies(context: RoleEvidence): Promise<void> {
  const { name, read, limitations } = context;
  const attached = await read(['iam', 'list-attached-role-policies', '--role-name', name, '--no-paginate']);
  if (attached.IsTruncated) limitations.push('Attached role-policy listing is truncated.');
  const policies = Array.isArray(attached.AttachedPolicies) ? attached.AttachedPolicies : [];
  for (const policy of policies.slice(0, MAX_POLICIES)) {
    const arn = policy.PolicyArn;
    if (typeof arn !== 'string' || !/^arn:aws:iam::(?:aws|[0-9]{12}):policy\/[\w+=,.@/-]+$/.test(arn)) continue;
    const metadata = await read(['iam', 'get-policy', '--policy-arn', arn]);
    const version = metadata.Policy?.DefaultVersionId;
    if (typeof version !== 'string' || !/^v[1-9][0-9]*$/.test(version)) continue;
    const value = await read(['iam', 'get-policy-version', '--policy-arn', arn, '--version-id', version]);
    context.documents.push(value.PolicyVersion?.Document);
    observed(context, 'aws:iam:GetPolicyVersion', `${arn}/${version}`);
  }
}

function collectCandidates(documents: readonly unknown[], limitations: string[]): PermissionCandidate[] {
  const candidates = new Map<string, PermissionCandidate>();
  for (let document of documents) {
    try {
      document = decodeIamDocument(document);
    } catch {
      limitations.push('An IAM policy document could not be decoded.');
      continue;
    }
    if (!document || typeof document !== 'object') continue;
    for (const statement of iamStatements(document)) collectStatementPermissions(statement, candidates, limitations);
  }
  return [...candidates.values()];
}

function collectStatementPermissions(rawStatement: unknown, candidates: Map<string, PermissionCandidate>, limitations: string[]): void {
  if (!rawStatement || typeof rawStatement !== 'object') return;
  const statement = rawStatement as Record<string, unknown>;
  if (statement.Effect !== 'Allow') return;
  if (statement.NotAction || statement.NotResource) {
    limitations.push('NotAction/NotResource candidate enumeration is unsupported.');
    return;
  }
  for (const action of strings(statement.Action)) {
    if (!/^[a-zA-Z0-9-]+:[a-zA-Z0-9]+$/.test(action)) {
      limitations.push('Wildcard action expansion is unsupported.');
      continue;
    }
    collectActionResources({ action, resources: strings(statement.Resource) }, candidates, limitations);
  }
}

function collectActionResources({ action, resources }: { action: string; resources: string[] },
  candidates: Map<string, PermissionCandidate>, limitations: string[]): void {
  for (const resource of resources) {
    if (/[*?$]/.test(resource) || !resource.startsWith('arn:aws:')) {
      limitations.push('Wildcard or contextual resource expansion is unsupported.');
      continue;
    }
    if (candidates.size >= MAX_CANDIDATES) {
      limitations.push('Authority candidate limit reached.');
      break;
    }
    candidates.set(`${action}\n${resource}`, { action, resource });
  }
}

async function simulatePermission(context: RoleEvidence, { action, resource }: PermissionCandidate): Promise<boolean> {
  try {
    const simulation = await context.read(['iam', 'simulate-principal-policy', '--policy-source-arn', context.role,
      '--action-names', action, '--resource-arns', resource, '--no-paginate']);
    if (simulation.IsTruncated || !Array.isArray(simulation.EvaluationResults)) return false;
    const evaluation = simulation.EvaluationResults.find((item: any) => item.EvalActionName === action && item.EvalResourceName === resource);
    if (!isAllowedEvaluation(evaluation)) return false;
    observed(context, 'aws:iam:SimulatePrincipalPolicy', `${context.role} -> ${action} ${resource}`);
    return true;
  } catch {
    context.limitations.push('IAM simulation unavailable for a candidate permission.');
    return false;
  }
}

function isAllowedEvaluation(evaluation: any): boolean {
  return evaluation && evaluation.EvalDecision === 'allowed' && Array.isArray(evaluation.MissingContextValues)
    && !evaluation.MissingContextValues.length
    && evaluation.PermissionsBoundaryDecisionDetail?.AllowedByPermissionsBoundary !== false
    && evaluation.OrganizationsDecisionDetail?.AllowedByOrganizations !== false;
}

function candidateAuthority({ action, resource }: PermissionCandidate): Authority[number] {
  return { provider: 'aws', operation: action, resources: { resource: [resource] } };
}
