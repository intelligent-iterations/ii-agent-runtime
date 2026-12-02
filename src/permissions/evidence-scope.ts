import type { PreflightInput } from './tool-preflight.js';
import type { ToolConstraints, ToolGrant } from './tool-session.js';
import type { AuthorityInventory } from './provider-inspectors.js';

export const MAX_RESOURCES = 64;
export function grantsForOperations(inspectionInput: PreflightInput, provider: string, operations: readonly string[]): ToolGrant[] {
  return inspectionInput.grants.filter(grant => grant.subject === inspectionInput.subject && inspectionInput.tools.some(tool => tool.name === grant.tool && tool.provider === provider && operations.includes(tool.operation)));
}
export function emptyAuthorityInventory(provider: string): AuthorityInventory {
  return { provider, evidence: [], resources: [], complete: false,
    limitations: ['Collected execution identities do not establish their effective IAM authority or all execution protections.'] };
}
/** Enumerate exact finite grant scopes, with a cap before making network requests. */
export function boundedGrantScopes(grant: ToolGrant, fields: readonly string[]): Record<string, string>[] {
  let resourceScopes: Record<string, string>[] = [{}];
  for (const field of fields) {
    const values = grant.resources[field];
    if (!values?.length || values.some(value => typeof value !== 'string') || resourceScopes.length * values.length > MAX_RESOURCES) return [];
    resourceScopes = resourceScopes.flatMap(item => values.map(value => ({ ...item, [field]: String(value) })));
  }
  return resourceScopes;
}
export function finiteScope(resourceBindings: Record<string, string>): ToolConstraints {
  return Object.fromEntries(Object.entries(resourceBindings).map(([key, value]) => [key, [value]]));
}

interface EvidenceScope<Target> {
  key: string;
  scope: Record<string, string>;
  target: Target;
}

/** Deduplicate exact observation targets before any provider reads. */
export function* distinctEvidenceScopes<Target>(grants: readonly ToolGrant[],
  candidates: (grant: ToolGrant) => Iterable<EvidenceScope<Target>>): Iterable<EvidenceScope<Target>> {
  const observed = new Set<string>();
  for (const grant of grants) {
    for (const candidate of candidates(grant)) {
      if (observed.has(candidate.key)) continue;
      observed.add(candidate.key);
      yield candidate;
      if (observed.size === MAX_RESOURCES) return;
    }
  }
}
