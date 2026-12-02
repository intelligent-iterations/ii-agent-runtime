import type { AuthorityResource } from '../provider-inspectors.js';
import type { PreflightEvidence } from '../tool-preflight.js';

const candidates = ['Microsoft.Compute/virtualMachines/read', 'Microsoft.Compute/virtualMachines/delete',
  'Microsoft.Compute/virtualMachines/write', 'Microsoft.Authorization/roleAssignments/write'];
const version = '2022-04-01';
const roleId = /^\/(?:subscriptions\/[0-9a-f-]{36}\/)?providers\/Microsoft\.Authorization\/roleDefinitions\/[0-9a-f-]{36}$/i;
const actionPattern = /^[a-zA-Z0-9.*\/-]{1,256}$/;
const ancestor = (scope: string, resource: string) => resource.toLowerCase() === scope.toLowerCase() ||
  resource.toLowerCase().startsWith(scope.toLowerCase().replace(/\/$/, '') + '/');
function matches(pattern: string, action: string): boolean {
  const parts = pattern.toLowerCase().split('*');
  const target = action.toLowerCase();
  if (parts.length === 1) return target === parts[0];
  if (!target.startsWith(parts[0]!)) return false;
  let offset = parts[0]!.length;
  for (const part of parts.slice(1, -1)) {
    const found = target.indexOf(part, offset);
    if (found < 0) return false;
    offset = found + part.length;
  }
  const last = parts.at(-1)!;
  return target.endsWith(last) && target.length - last.length >= offset;
}
interface VmAuthorityRequest { principal: string; id: string; field: string }
type EvidenceRead = (url: URL) => Promise<any>;
interface VmAuthority {
  potentialAuthority: NonNullable<AuthorityResource['potentialAuthority']>;
  evidence: PreflightEvidence[];
  limitations: string[];
}

function actionPatterns(rawActions: unknown): rawActions is string[] {
  return Array.isArray(rawActions) && rawActions.every(item => typeof item === 'string' && actionPattern.test(item));
}

function allows(permission: any, action: string): boolean {
  if (!permission || !actionPatterns(permission.actions)) return false;
  const excluded = permission.notActions === undefined ? [] : permission.notActions;
  if (!actionPatterns(excluded)) return false;
  return permission.actions.some((pattern: string) => matches(pattern, action))
    && !excluded.some(pattern => matches(pattern, action));
}

/** Evaluate direct role assignments on the reached VM after checking for deny assignments. */
export async function azureVmAuthority(request: VmAuthorityRequest, read: EvidenceRead): Promise<VmAuthority> {
  const vmAuthority: VmAuthority = { potentialAuthority: [], evidence: [], limitations: [
    'Only four control-plane actions on the reached VM are assessed. Group-based, eligible/PIM, data-plane and management-group assignments are not analyzed.',
    'Role assignments indicate potential authority; VM code execution, Azure Policy and service-side restrictions remain unverified.',
  ] };
  try {
    const assignments = await readableAssignments(request.id, read, vmAuthority);
    if (!assignments) return vmAuthority;
    const allowed = await actionsAllowedByAssignments(assignments, request, { read, result: vmAuthority });
    vmAuthority.potentialAuthority = [...allowed].map(operation => ({ provider: 'azure', operation, resources: { [request.field]: [request.id] } }));
  } catch {
    vmAuthority.limitations.push('Azure role or deny-assignment reads failed; authority remains unverified.');
  }
  vmAuthority.limitations = [...new Set(vmAuthority.limitations)];
  return vmAuthority;
}

interface AssignmentEvidence { read: EvidenceRead; result: VmAuthority }

function authorityUrl(path: string, filter = false): URL {
  const target = new URL(path, 'https://management.azure.com');
  target.searchParams.set('api-version', version);
  if (filter) target.searchParams.set('$filter', 'atScope()');
  return target;
}

function observed(vmAuthority: VmAuthority, source: URL, resource: string): void {
  vmAuthority.evidence.push({ source: source.href, resource, observedAt: Date.now() });
}

async function readableAssignments(id: string, read: EvidenceRead, vmAuthority: VmAuthority): Promise<unknown[] | undefined> {
  const denyUrl = authorityUrl(`${id}/providers/Microsoft.Authorization/denyAssignments`, true);
  const denies = await read(denyUrl);
  // Read a complete empty list before assessing direct role assignments.
  if (!Array.isArray(denies.value) || denies.nextLink || denies.value.length) {
    vmAuthority.limitations.push('Deny assignments are present, malformed or incomplete; their applicability is not evaluated.');
    return;
  }
  observed(vmAuthority, denyUrl, id);
  const assignmentsUrl = authorityUrl(`${id}/providers/Microsoft.Authorization/roleAssignments`, true);
  const assignments = await read(assignmentsUrl);
  if (!Array.isArray(assignments.value) || assignments.nextLink) {
    vmAuthority.limitations.push('Role assignment listing is malformed or incomplete.');
    return;
  }
  observed(vmAuthority, assignmentsUrl, id);
  return assignments.value;
}

async function actionsAllowedByAssignments(assignments: unknown[], request: VmAuthorityRequest,
  context: AssignmentEvidence): Promise<Set<string>> {
  const allowed = new Set<string>();
  let roleReads = 0;
  for (const assignment of assignments) {
    const reference = roleReference(assignment, request, context.result);
    if (!reference) continue;
    if (roleReads++ >= 16) {
      context.result.limitations.push('Role definition read limit reached.');
      break;
    }
    for (const action of await roleActions(reference, context)) allowed.add(action);
  }
  return allowed;
}

function roleReference(assignment: any, request: VmAuthorityRequest, vmAuthority: VmAuthority): string | undefined {
  const props = assignment?.properties;
  if (!appliesToVm(props, request)) return;
  if (props.condition != null && props.condition !== '') {
    vmAuthority.limitations.push('Conditional role assignments are not evaluated.');
    return;
  }
  const reference = props.roleDefinitionId;
  if (typeof reference !== 'string' || !roleId.test(reference)) {
    vmAuthority.limitations.push('Unsupported role definition reference.');
    return;
  }
  return reference;
}

function appliesToVm(props: any, { principal, id }: VmAuthorityRequest): boolean {
  return typeof props?.principalId === 'string' && props.principalId.toLowerCase() === principal.toLowerCase()
    && typeof props.scope === 'string' && ancestor(props.scope, id);
}

async function roleActions(reference: string, { read, result }: AssignmentEvidence): Promise<string[]> {
  const url = authorityUrl(reference);
  const definition = await read(url);
  if (typeof definition.id !== 'string' || definition.id.toLowerCase() !== reference.toLowerCase()
      || !Array.isArray(definition.properties?.permissions)) {
    result.limitations.push('A role definition was malformed or mismatched.');
    return [];
  }
  observed(result, url, reference);
  return candidates.filter(action => definition.properties.permissions.some((permission: unknown) => allows(permission, action)));
}
