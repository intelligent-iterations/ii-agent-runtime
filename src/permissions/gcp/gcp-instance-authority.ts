import type { AuthorityResource } from '../provider-inspectors.js';
import type { PreflightEvidence } from '../tool-preflight.js';

/** Provider-owned checks on the resource already reached by the agent's grants.
 * No account enumeration, permission probing with the backing key, or mutations.
 */
const permissions = ['compute.instances.get', 'compute.instances.delete', 'compute.instances.setServiceAccount', 'compute.instances.setIamPolicy'];
export const gcpTroubleshooterUrl = 'https://policytroubleshooter.googleapis.com/v3/iam:troubleshoot';
export type GcpTroubleshoot = (body: { accessTuple: { principal: string; fullResourceName: string; permission: string } }) => Promise<any>;
type Authority = NonNullable<AuthorityResource['potentialAuthority']>[number];

interface TroubleshootRequest {
  principal: string;
  fullResourceName: string;
  candidates: readonly string[];
  scope: Record<string, string>;
}

/** Ask Policy Troubleshooter about exact permissions on one resource. Only CAN_ACCESS counts as authority. */
export async function gcpTroubleshootPermissions(
  { principal, fullResourceName, candidates, scope }: TroubleshootRequest, evaluate: GcpTroubleshoot,
): Promise<{ potentialAuthority: Authority[]; evidence: PreflightEvidence[]; limitations: string[] }> {
  const permissionEvidence = { potentialAuthority: [] as Authority[], evidence: [] as PreflightEvidence[], limitations: [] as string[] };
  for (const permission of candidates) {
    const accessTuple = { principal, fullResourceName, permission };
    try {
      const value = await evaluate({ accessTuple });
      if (value?.accessTuple?.principal !== principal || value.accessTuple.fullResourceName !== fullResourceName ||
          value.accessTuple.permission !== permission) { permissionEvidence.limitations.push('A Policy Troubleshooter response did not match its request.'); continue; }
      // Use the overall result, not an allow-policy explanation that a deny or
      // principal access boundary may override. Unknown conditions stay unknown.
      if (value.overallAccessState !== 'CAN_ACCESS') {
        reportUnresolvedAccess(value.overallAccessState, permissionEvidence.limitations);
        continue;
      }
      permissionEvidence.potentialAuthority.push({ provider: 'gcp', operation: permission,
        resources: Object.fromEntries(Object.entries(scope).map(([key, item]) => [key, [item]])) });
      permissionEvidence.evidence.push({ source: gcpTroubleshooterUrl, resource: `${principal} -> ${permission} ${fullResourceName}`, observedAt: Date.now() });
    } catch { permissionEvidence.limitations.push('Policy Troubleshooter is unavailable for some candidate permissions.'); }
  }
  permissionEvidence.limitations = [...new Set(permissionEvidence.limitations)];
  return permissionEvidence;
}

function reportUnresolvedAccess(statusMessage: unknown, limitations: string[]): void {
  if (statusMessage !== 'CANNOT_ACCESS') limitations.push('Some IAM checks have missing information or conditional access.');
}

export async function gcpInstanceAuthority(principal: string, scope: Record<string, string>, evaluate: GcpTroubleshoot,
): Promise<{ potentialAuthority: NonNullable<AuthorityResource['potentialAuthority']>; evidence: PreflightEvidence[]; limitations: string[] }> {
  const fullResourceName = `//compute.googleapis.com/projects/${scope.project}/zones/${scope.zone}/instances/${scope.instance}`;
  const checked = await gcpTroubleshootPermissions({ principal, fullResourceName, candidates: permissions, scope }, evaluate);
  return { ...checked, limitations: [...new Set([
    'Only get, delete, setServiceAccount and setIamPolicy on the reached instance are assessed; other resources and permissions remain unassessed.',
    'Policy Troubleshooter evaluates IAM, not startup-script execution, VM access scopes, service state or organization-policy restrictions on an operation.',
    ...checked.limitations,
  ])] };
}
