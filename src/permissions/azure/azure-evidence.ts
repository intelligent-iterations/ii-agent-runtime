import type { PreflightEvidence, PreflightInput } from '../tool-preflight.js';
import type { AuthorityInventory, AuthorityResource } from '../provider-inspectors.js';
import { azureVmAuthority } from './azure-vm-authority.js';
import { readCloudEvidence, type CloudEvidenceOptions } from '../cloud-evidence-http.js';
import type { ToolGrant } from '../tool-session.js';
import { boundedGrantScopes, distinctEvidenceScopes, emptyAuthorityInventory, finiteScope, grantsForOperations } from '../evidence-scope.js';

const azureVm = /^\/subscriptions\/[0-9a-fA-F-]{36}\/resourceGroups\/[a-zA-Z0-9._()-]+\/providers\/Microsoft\.Compute\/virtualMachines\/[a-zA-Z0-9._-]+$/;

interface VmTarget { id: string; field: string; url: URL }
const principalId = /^[0-9a-fA-F-]{36}$/;

/** Read identity metadata on explicitly granted VMs. */
export function azureEvidenceCollector(evidenceOptions: CloudEvidenceOptions) {
  return (inspectionInput: PreflightInput) => collectVmEvidence(inspectionInput, evidenceOptions);
}

async function collectVmEvidence(inspectionInput: PreflightInput, evidenceOptions: CloudEvidenceOptions): Promise<AuthorityInventory> {
  const resources: AuthorityResource[] = [];
  const evidence: PreflightEvidence[] = [];
  const readAuthority = boundedAuthorityReads(evidenceOptions, inspectionInput.signal);
  const grants = grantsForOperations(inspectionInput, 'azure', ['Microsoft.Compute/virtualMachines/runCommand/action',
    'Microsoft.Compute/virtualMachines/extensions/write', 'Microsoft.Compute/virtualMachines/write']);
  for (const { scope, target } of distinctEvidenceScopes(grants, vmScopes)) {
    try {
      const value = await readCloudEvidence(evidenceOptions, { url: target.url, signal: inspectionInput.signal });
      if (!matchesVm(value, target.id)) continue;
      evidence.push({ source: target.url.href, resource: target.id, observedAt: Date.now() });
      const identities = vmIdentities(value.identity);
      for (const principal of identities) {
        const authority = await azureVmAuthority({ principal, id: target.id, field: target.field }, readAuthority);
        evidence.push(...authority.evidence);
        resources.push({ scope: finiteScope(scope), executionIdentity: principal,
          potentialAuthority: authority.potentialAuthority, limitations: authority.limitations });
      }
    } catch { /* Missing or malformed provider evidence stays unknown. */ }
  }
  return { ...emptyAuthorityInventory('azure'), resources, evidence };
}

function* vmScopes(grant: ToolGrant): Iterable<{ key: string; scope: Record<string, string>; target: VmTarget }> {
  const field = grant.resources.resourceId ? 'resourceId' : 'resource';
  for (const scope of boundedGrantScopes(grant, [field])) {
    const id = scope[field]!;
    if (!azureVm.test(id)) continue;
    const url = new URL(id, 'https://management.azure.com');
    url.searchParams.set('api-version', '2024-11-01');
    yield { scope, key: id.toLowerCase(), target: { id, field, url } };
  }
}

function matchesVm(virtualMachine: any, id: string): boolean {
  return typeof virtualMachine.id === 'string' && virtualMachine.id.toLowerCase() === id.toLowerCase();
}

function vmIdentities(identity: any): string[] {
  const assigned = Object.values(identity?.userAssignedIdentities ?? {}).map((item: any) => item?.principalId);
  return [identity?.principalId, ...assigned].filter((item): item is string => typeof item === 'string' && principalId.test(item));
}

function boundedAuthorityReads(evidenceOptions: CloudEvidenceOptions, signal: AbortSignal) {
  let reads = 0;
  return (url: URL) => {
    if (reads++ >= 64 || signal.aborted) throw Error('Azure authority collection limit reached');
    return readCloudEvidence(evidenceOptions, { url, signal });
  };
}
