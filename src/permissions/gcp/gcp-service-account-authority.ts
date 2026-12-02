import type { AuthorityResource } from '../provider-inspectors.js';
import type { PreflightEvidence } from '../tool-preflight.js';
import { gcpTroubleshootPermissions, type GcpTroubleshoot } from './gcp-instance-authority.js';
import { policyMembers, policyRecord } from './gcp-policy-document.js';

type Authority = NonNullable<AuthorityResource['potentialAuthority']>[number];
/** Reads one project's IAM policy (Cloud Resource Manager `getIamPolicy`). Supplied by the trusted collector. */
export type GcpProjectPolicyRead = (project: string) => Promise<any>;

const MAX_PROJECTS = 4;
/** High-impact project-level permissions checked with Policy Troubleshooter. Roles are listed, not expanded. */
export const gcpServiceAccountPermissions: readonly string[] = Object.freeze([
  'resourcemanager.projects.setIamPolicy', 'iam.serviceAccounts.actAs', 'iam.serviceAccounts.getAccessToken', 'iam.serviceAccountKeys.create',
  'cloudfunctions.functions.update', 'run.services.update', 'firebasehosting.sites.update', 'secretmanager.versions.access',
]);
const role = /^(?:roles|projects\/[a-z0-9-]+\/roles|organizations\/[0-9]+\/roles)\/[A-Za-z0-9_.]{1,128}$/;

/** The project that owns a service account, from its email; undefined for accounts of unknown form. */
export function gcpServiceAccountProject(email: string): string | undefined {
  return /^[a-z0-9-]+@([a-z][a-z0-9-]{4,28}[a-z0-9])\.iam\.gserviceaccount\.com$/.exec(email)?.[1]
    ?? /^([0-9]{1,20})-compute@developer\.gserviceaccount\.com$/.exec(email)?.[1]
    ?? /^([a-z][a-z0-9-]{4,28}[a-z0-9])@appspot\.gserviceaccount\.com$/.exec(email)?.[1];
}

interface ServiceAccountAuthorityRequest {
  email: string;
  projects: readonly string[];
  readPolicy: GcpProjectPolicyRead;
  troubleshoot: GcpTroubleshoot;
}
interface ServiceAccountAuthority {
  potentialAuthority: Authority[];
  /** Roles bound to the account on each project, before IAM evaluation. */
  declaredAuthority: Authority[];
  evidence: PreflightEvidence[];
  limitations: string[];
  /** Every binding read on each project, for trust analysis by the caller. */
  bindings: Map<string, unknown[]>;
}

/** Read project roles and provider-evaluated permissions for one service account in named projects. */
export async function gcpServiceAccountAuthority({ email, projects, readPolicy, troubleshoot }: ServiceAccountAuthorityRequest): Promise<ServiceAccountAuthority> {
  const serviceAccountAuthority: ServiceAccountAuthority = { potentialAuthority: [], declaredAuthority: [], evidence: [], bindings: new Map(),
    limitations: [
      "Roles are listed as bound on the named projects only; folder, organization and other projects' bindings are not listed.",
      'Bound roles are not expanded into permissions; only the checked permissions are provider-evaluated.',
    ] };
  const member = `serviceaccount:${email.toLowerCase()}`;
  for (const project of projects.slice(0, MAX_PROJECTS)) {
    try {
      const bindings = projectBindings(await readPolicy(project));
      serviceAccountAuthority.bindings.set(project, bindings);
      serviceAccountAuthority.evidence.push({ source: `https://cloudresourcemanager.googleapis.com/v1/projects/${project}:getIamPolicy`,
        resource: `projects/${project}`, observedAt: Date.now() });
      collectBoundRoles({ bindings, member, project }, serviceAccountAuthority);
    } catch {
      serviceAccountAuthority.limitations.push(`The IAM policy of project ${project} could not be read; its role bindings are unknown.`);
      continue;
    }
    const checked = await gcpTroubleshootPermissions({
      principal: email, fullResourceName: `//cloudresourcemanager.googleapis.com/projects/${project}`,
      candidates: gcpServiceAccountPermissions, scope: { project },
    }, troubleshoot);
    serviceAccountAuthority.potentialAuthority.push(...checked.potentialAuthority);
    serviceAccountAuthority.evidence.push(...checked.evidence);
    serviceAccountAuthority.limitations.push(...checked.limitations);
  }
  if (projects.length > MAX_PROJECTS) serviceAccountAuthority.limitations.push('Project limit reached; further projects are not assessed.');
  return { ...serviceAccountAuthority, limitations: [...new Set(serviceAccountAuthority.limitations)] };
}

function projectBindings(policy: unknown): unknown[] {
  if (!policyRecord(policy) || policy.bindings !== undefined && !Array.isArray(policy.bindings)) throw Error('Invalid policy');
  return (policy.bindings ?? []) as unknown[];
}

function collectBoundRoles({ bindings, member, project }: { bindings: unknown[]; member: string; project: string },
  serviceAccountAuthority: ServiceAccountAuthority): void {
  for (const binding of bindings) {
    if (!policyRecord(binding) || typeof binding.role !== 'string' || !role.test(binding.role)) continue;
    if (!policyMembers(binding).some(item => item.toLowerCase() === member)) continue;
    if (binding.condition) serviceAccountAuthority.limitations.push(`${binding.role} on ${project} is conditional; its condition is not evaluated.`);
    serviceAccountAuthority.declaredAuthority.push({ provider: 'gcp', operation: binding.role, resources: { project: [project] } });
  }
}
