import { policyMembers, policyRecord } from './gcp-policy-document.js';

interface TrustRequest { repository: string; subject?: string; federation?: string }
interface WorkloadIdentityPool { projectNumber: string; name: string }
interface GithubIdentity { repository: string; owner: string; subject: string | undefined; pool: WorkloadIdentityPool | undefined }
type Trust = 'admits' | 'excludes' | 'unknown';
interface BindingAssessment { results: Set<Trust>; limitations: string[] }

// Roles that let a federated GitHub token obtain the service account's access tokens.
const tokenRoles = new Set(['roles/iam.workloadIdentityUser', 'roles/iam.serviceAccountTokenCreator']);
const federated = /^(principalSet|principal):\/\/iam\.googleapis\.com\/projects\/([0-9]+)\/locations\/global\/workloadIdentityPools\/([a-z0-9-]+)\/(.+)$/;

/** Assess service-account impersonation through conventional GitHub workload identity selectors. */
export function gcpGithubWorkloadIdentityTrust(bindings: readonly unknown[], request: TrustRequest): {
  trust: Trust;
  limitations: string[];
} {
  const limitations = ["The workload identity provider's attribute mapping and condition are not read; they can reject tokens a binding admits."];
  const pool = requestedPool(request.federation);
  if (!pool) limitations.push("The workflow's workload identity provider is not resolved; bindings in every pool are considered.");
  const repository = request.repository.toLowerCase();
  const identity = { repository, owner: repository.split('/')[0]!, subject: request.subject, pool };
  const assessment: BindingAssessment = { results: new Set(), limitations };
  for (const binding of bindings) assessBinding(binding, identity, assessment);
  const trust = assessment.results.has('admits') ? 'admits' : assessment.results.has('unknown') ? 'unknown' : 'excludes';
  if (trust === 'excludes') limitations.push("No read binding admits this repository's tokens; bindings inherited from folders or the organization are not read.");
  return { trust, limitations: [...new Set(limitations)] };
}

function requestedPool(federation: string | undefined): WorkloadIdentityPool | undefined {
  if (!federation) return;
  const match = /^projects\/([0-9]+)\/locations\/global\/workloadIdentityPools\/([a-z0-9-]+)\//.exec(federation);
  if (match) return { projectNumber: match[1]!, name: match[2]! };
}

function assessBinding(binding: unknown, identity: GithubIdentity, { results, limitations }: BindingAssessment): void {
  if (!policyRecord(binding) || typeof binding.role !== 'string') return;
  const custom = /^(?:projects|organizations)\//.test(binding.role);
  if (!tokenRoles.has(binding.role) && !custom) return;
  for (const item of policyMembers(binding)) {
    const member = federated.exec(item);
    if (!matchesPool(member, identity.pool)) continue;
    if (custom) {
      results.add('unknown');
      limitations.push(`Custom role ${binding.role} is bound to federated principals and is not expanded.`);
      continue;
    }
    const trust = assessSelector({ kind: member[1]!, selector: member[4]! }, identity, limitations);
    if (trust !== 'excludes' && binding.condition) {
      results.add('unknown');
      limitations.push(`A ${binding.role} binding is conditional; its condition is not evaluated.`);
    } else {
      results.add(trust);
    }
  }
}

function matchesPool(member: RegExpExecArray | null, pool: WorkloadIdentityPool | undefined): member is RegExpExecArray {
  return member !== null && (!pool || member[2] === pool.projectNumber && member[3] === pool.name);
}

function assessSelector({ kind, selector }: { kind: string; selector: string }, identity: GithubIdentity, limitations: string[]): Trust {
  if (kind === 'principalSet') {
    const trust = assessPrincipalSet(selector, identity, limitations);
    if (trust) return trust;
  }
  if (kind === 'principal' && selector.startsWith('subject/')) {
    if (identity.subject !== undefined) return selector.slice('subject/'.length) === identity.subject ? 'admits' : 'excludes';
    limitations.push('The job OIDC subject could not be determined from the workflow.');
    return 'unknown';
  }
  limitations.push(`Federated member selector ${selector.split('/')[0]} is not evaluated.`);
  return 'unknown';
}

function assessPrincipalSet(selector: string, identity: GithubIdentity, limitations: string[]): Trust | undefined {
  if (selector === '*') {
    limitations.push('A binding admits every identity in the workload identity pool, not only this repository.');
    return 'admits';
  }
  if (selector.startsWith('attribute.repository/'))
    return selector.slice('attribute.repository/'.length).toLowerCase() === identity.repository ? 'admits' : 'excludes';
  if (!selector.startsWith('attribute.repository_owner/')) return;
  if (selector.slice('attribute.repository_owner/'.length).toLowerCase() !== identity.owner) return 'excludes';
  limitations.push(`A binding admits every repository owned by ${identity.owner}, not only this repository.`);
  return 'admits';
}
