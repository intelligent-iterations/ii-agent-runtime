import { gcpGithubWorkloadIdentityTrust } from './gcp-workflow-trust.js';
import type { PreflightEvidence, PreflightInput } from '../tool-preflight.js';
import type { AuthorityInventory, AuthorityResource } from '../provider-inspectors.js';
import type { WorkflowIdentityAssessment, WorkflowIdentityAssessor, WorkflowIdentityRequest } from '../github/workflow-authority.js';
import { gcpInstanceAuthority, gcpTroubleshooterUrl } from './gcp-instance-authority.js';
import { gcpServiceAccountAuthority, gcpServiceAccountProject } from './gcp-service-account-authority.js';
import { readCloudEvidence, type CloudEvidenceOptions } from '../cloud-evidence-http.js';
import type { ToolGrant } from '../tool-session.js';
import { boundedGrantScopes, distinctEvidenceScopes, emptyAuthorityInventory, finiteScope, grantsForOperations } from '../evidence-scope.js';

const resourceSegment = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,254}$/;

/** Reads only exact Compute instances implicated by startup-code grants. */
export function gcpEvidenceCollector(evidenceOptions: CloudEvidenceOptions) {
  return (inspectionInput: PreflightInput) => collectInstanceEvidence(evidenceOptions, inspectionInput);
}

async function collectInstanceEvidence(evidenceOptions: CloudEvidenceOptions, inspectionInput: PreflightInput): Promise<AuthorityInventory> {
  const resources: AuthorityResource[] = [];
  const evidence: PreflightEvidence[] = [];
  const evaluate = boundedRequests(evidenceOptions, inspectionInput.signal);
  const grants = grantsForOperations(inspectionInput, 'gcp', ['compute.instances.setMetadata', 'compute.instances.reset', 'compute.instances.start']);
  for (const { scope, target } of distinctEvidenceScopes(grants, instanceScopes)) {
    try {
      const value = await readCloudEvidence(evidenceOptions, { url: target, signal: inspectionInput.signal });
      if (!matchesInstance(value, scope)) continue;
      evidence.push({ source: target.href, resource: `projects/${scope.project}/zones/${scope.zone}/instances/${scope.instance}`,
        observedAt: Date.now() });
      for (const email of instanceAccounts(value.serviceAccounts)) {
        const authority = await gcpInstanceAuthority(email, scope, body => evaluate(new URL(gcpTroubleshooterUrl), body));
        evidence.push(...authority.evidence);
        resources.push({ scope: finiteScope(scope), executionIdentity: email,
          potentialAuthority: authority.potentialAuthority, limitations: authority.limitations });
      }
    } catch { /* Missing visibility remains unknown. */ }
  }
  return { ...emptyAuthorityInventory('gcp'), resources, evidence };
}

const instanceAccountEmail = /^[a-zA-Z0-9._-]+@[a-zA-Z0-9.-]+\.gserviceaccount\.com$/;
const gcpServiceAccountEmail = /^[a-z0-9][a-z0-9._-]{0,99}@[a-z0-9][a-z0-9.-]{0,99}\.gserviceaccount\.com$/;
const gcpProject = /^[a-z0-9][a-z0-9-]{3,62}$/;
const policyRead = { options: { requestedPolicyVersion: 3 } };

function* instanceAccounts(accounts: { email?: unknown }[]): Iterable<string> {
  for (const { email } of accounts) {
    if (typeof email === 'string' && instanceAccountEmail.test(email)) yield email;
  }
}

function* instanceScopes(grant: ToolGrant) {
  for (const scope of boundedGrantScopes(grant, ['project', 'zone', 'instance'])) {
    if (!Object.values(scope).every(value => resourceSegment.test(value))) continue;
    const url = new URL(`/compute/v1/projects/${scope.project}/zones/${scope.zone}/instances/${scope.instance}`, 'https://compute.googleapis.com');
    yield { scope, key: url.href, target: url };
  }
}

function matchesInstance(instance: any, scope: Record<string, string>): boolean {
  const zone = `/compute/v1/projects/${scope.project}/zones/${scope.zone}`;
  return instance.name === scope.instance && Array.isArray(instance.serviceAccounts)
    && [`https://www.googleapis.com${zone}`, `https://compute.googleapis.com${zone}`].includes(instance.zone);
}

function boundedRequests(evidenceOptions: CloudEvidenceOptions, signal: AbortSignal) {
  let reads = 0;
  return (url: URL, body: unknown) => {
    if (signal.aborted || reads++ >= 64) throw Error('GCP authority collection limit reached');
    return readCloudEvidence(evidenceOptions, { url, signal, body });
  };
}

interface ServiceAccountEvidenceOptions extends CloudEvidenceOptions {
  /** Additional projects whose bindings are read for accounts used outside their home project. */
  projects?: readonly string[];
}

/** Assess a named service account's workflow trust, project role bindings, and fixed high-impact permissions. */
export function gcpWorkflowServiceAccountAssessor(options: ServiceAccountEvidenceOptions): WorkflowIdentityAssessor {
  return (request, signal) => assessServiceAccount(request, signal, options);
}

async function assessServiceAccount(request: WorkflowIdentityRequest, signal: AbortSignal,
  options: ServiceAccountEvidenceOptions): Promise<WorkflowIdentityAssessment> {
  if (request.provider !== 'gcp' || !gcpServiceAccountEmail.test(request.identity)) throw Error('Unsupported workflow identity');
  const read = boundedRequests(options, signal);
  const home = gcpServiceAccountProject(request.identity);
  const projects = [...new Set([...(home ? [home] : []), ...(options.projects ?? [])])].filter(project => gcpProject.test(project));
  const account = await readAccountPolicy(request.identity, read);
  const authority = await gcpServiceAccountAuthority({
    email: request.identity, projects,
    readPolicy: project => read(new URL(`/v1/projects/${project}:getIamPolicy`, 'https://cloudresourcemanager.googleapis.com'), policyRead),
    troubleshoot: body => read(new URL(gcpTroubleshooterUrl), body),
  });
  const homeBindings = home ? authority.bindings.get(home) ?? [] : [];
  const trust = assessWorkflowTrust(request, account.bindings, homeBindings);
  const limitations = home ? [] : ["The service account's home project cannot be derived from its email; its project bindings are not read."];
  return { identity: request.identity, trust: trust.trust, potentialAuthority: authority.potentialAuthority, declaredAuthority: authority.declaredAuthority,
    evidence: [...account.evidence, ...authority.evidence],
    limitations: [...new Set([...limitations, ...account.limitations, ...trust.limitations, ...authority.limitations])] };
}

async function readAccountPolicy(identity: string, read: ReturnType<typeof boundedRequests>): Promise<{
  evidence: PreflightEvidence[]; limitations: string[]; bindings?: unknown[];
}> {
  try {
    const url = new URL(`/v1/projects/-/serviceAccounts/${identity}:getIamPolicy`, 'https://iam.googleapis.com');
    const policy = await read(url, policyRead);
    if (policy.bindings !== undefined && !Array.isArray(policy.bindings)) throw Error('Invalid policy');
    return { bindings: policy.bindings ?? [], evidence: [{ source: url.href, resource: identity, observedAt: Date.now() }], limitations: [] };
  } catch {
    return { evidence: [], limitations: ["The service account's IAM policy could not be read; who may impersonate it is unverified."] };
  }
}

function assessWorkflowTrust(request: WorkflowIdentityRequest, account: unknown[] | undefined, home: unknown[]) {
  if (!request.oidc) return { trust: 'unknown' as const, limitations: ['The job uses a stored key; workload identity bindings do not apply.'] };
  if (!account) return { trust: 'unknown' as const, limitations: [] };
  // Project-level token-minting bindings on the home project apply to every account in it.
  return gcpGithubWorkloadIdentityTrust([...account, ...home], {
    repository: request.repository,
    ...(request.oidcSubject ? { subject: request.oidcSubject } : {}),
    ...(request.federation ? { federation: request.federation } : {}),
  });
}
