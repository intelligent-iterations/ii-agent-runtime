import type { PreflightCheck, PreflightEvidence, PreflightInput, PreflightInspector } from './tool-preflight.js';
import type { ToolConstraints, ToolDefinition, ToolGrant } from './tool-session.js';

/** Non-secret facts supplied by a trusted provider collector or reviewed inventory import. */
export interface AuthorityResource {
  /** Matches the actual argument/resource fields of a provider operation. */
  scope: ToolConstraints;
  /** Identity used by execution on this resource; this alone does not prove its effective permissions. */
  executionIdentity?: string;
  /** Collected authority of that identity. The checker compares this with grants itself. */
  authority?: readonly { provider: string; operation: string; resources: ToolConstraints }[];
  /** Provider-modeled authority, not a verified executable path. */
  potentialAuthority?: readonly { provider: string; operation: string; resources: ToolConstraints }[];
  limitations?: readonly string[];
  /** An approval the agent cannot alter, satisfy, or bypass. Omitted means unverified. */
  independentApproval?: boolean;
}
export interface AuthorityInventory {
  provider: string;
  evidence: readonly PreflightEvidence[];
  resources: readonly AuthorityResource[];
  /** Explicit completeness for the requested grant scopes, not for the whole cloud account. */
  complete: boolean;
  limitations?: readonly string[];
}
export interface PermissionRule {
  id: string;
  /** Every group needs at least one granted operation. */
  requires: readonly (readonly string[])[];
  summary: string;
  reference: string;
  /** These operations must apply to the same exact resource. */
  sameResource?: boolean;
}
function overlaps(left: ToolConstraints, right: ToolConstraints): boolean {
  return Object.entries(left).every(([key, values]) => !right[key] || values.some(value => right[key]!.includes(value)));
}
function scopeMatches(grant: ToolGrant, resource: AuthorityResource): boolean {
  return Object.entries(grant.resources).every(([key, values]) =>
    resource.scope[key]?.some(value => values.includes(value)) === true);
}

interface InspectorOptions {
  provider: string;
  rules: readonly PermissionRule[];
  /** Operations that this revision assesses, even if no rule matches. */
  coveredOperations: readonly string[];
  collect?: (inspectionInput: PreflightInput) => Promise<AuthorityInventory>;
}
interface RuleScope {
  tools: readonly ToolDefinition[];
  grants: readonly ToolGrant[];
  byName: ReadonlyMap<string, ToolDefinition>;
}
type Authority = NonNullable<AuthorityResource['authority']>[number];

export function permissionInspector(inspectorOptions: InspectorOptions): PreflightInspector {
  const coverageId = `${inspectorOptions.provider}.coverage`;
  return { provider: inspectorOptions.provider, checks: [coverageId, ...inspectorOptions.rules.map(rule => rule.id)],
    inspect: input => inspectRules(input, inspectorOptions, coverageId) };
}

async function inspectRules(inspectionInput: PreflightInput, inspectorOptions: InspectorOptions, coverageId: string): Promise<PreflightCheck[]> {
  const scope = ruleScope(inspectionInput, inspectorOptions.provider);
  const base = (id: string) => inactiveCheck(id, inspectorOptions.provider, scope.tools);
  const checks = [operationCoverage(base(coverageId), scope.tools, inspectorOptions.coveredOperations)];
  let inventory: AuthorityInventory | undefined;
  for (const rule of inspectorOptions.rules) {
    const groups = rule.requires.map(group => scope.grants.filter(grant => group.includes(scope.byName.get(grant.tool)!.operation)));
    if (!prerequisitesMet(rule, groups)) {
      checks.push(base(rule.id));
      continue;
    }
    inventory ??= await inspectorOptions.collect?.(inspectionInput);
    const candidates = inventory?.provider === inspectorOptions.provider ? inventory.resources : [];
    checks.push(assessRule({ rule, base: base(rule.id), groups, candidates, inventory }, inspectionInput));
  }
  return checks;
}

function ruleScope(inspectionInput: PreflightInput, provider: string): RuleScope {
  const tools = inspectionInput.tools.filter(tool => tool.provider === provider);
  const byName = new Map<string, ToolDefinition>();
  for (const tool of tools) {
    if (!byName.has(tool.name)) byName.set(tool.name, tool);
  }
  const grants = inspectionInput.grants.filter(grant => grant.subject === inspectionInput.subject && byName.has(grant.tool));
  return { tools, grants, byName };
}

function inactiveCheck(id: string, provider: string, tools: readonly ToolDefinition[]): PreflightCheck {
  return { id, provider, status: 'not-applicable', severity: 'info',
    summary: "The configured grants do not meet this rule's operation prerequisites.", tools: tools.map(tool => tool.name),
    path: [], evidence: [], limitations: ['Known-pattern assessment only; arbitrary code and unlisted escalation techniques are not analyzed.'] };
}

function operationCoverage(base: PreflightCheck, tools: readonly ToolDefinition[], covered: readonly string[]): PreflightCheck {
  const unsupported = tools.filter(tool => !covered.includes(tool.operation)).map(tool => tool.operation);
  if (unsupported.length) return { ...base, status: 'unknown', summary: `Unsupported operations: ${unsupported.join(', ')}` };
  return { ...base, summary: 'All configured operation identifiers are covered by this rule catalog; environment coverage is reported per check.' };
}

function prerequisitesMet(rule: PermissionRule, groups: ToolGrant[][]): boolean {
  if (groups.some(group => !group.length)) return false;
  if (!rule.sameResource) return true;
  // Compare complete clauses, so disjoint resource grants never create a path.
  return groups[0]!.some(first => groups.every(group => group.some(grant =>
    overlaps(first.resources, grant.resources) && overlaps(grant.resources, first.resources))));
}

interface RuleAssessment {
  rule: PermissionRule;
  base: PreflightCheck;
  groups: ToolGrant[][];
  candidates: readonly AuthorityResource[];
  inventory: AuthorityInventory | undefined;
}

function assessRule({ rule, base, groups, candidates, inventory }: RuleAssessment, inspectionInput: PreflightInput): PreflightCheck {
  const matched = candidates.filter(resource => isScopedResource(resource, groups));
  const tools = [...new Set(groups.flat().map(grant => grant.tool))];
  const path = rule.requires.map(group => group.join(' or '));
  const check = { ...base, tools, path };
  // Argument-free clauses qualify only on the same resource as the observed authority.
  const controlled = matched.filter(resource => controlledResource(resource, groups));
  const direct = controlled.find(resource => resource.independentApproval === false && outsideGrants(resource.authority, inspectionInput).length);
  if (direct) return directFinding(check, { rule, resource: direct, inventory: inventory! }, outsideGrants(direct.authority, inspectionInput));
  const potential = controlled.find(resource => outsideGrants(resource.potentialAuthority, inspectionInput).length);
  if (potential) return potentialFinding(check, { rule, resource: potential, inventory: inventory! }, outsideGrants(potential.potentialAuthority, inspectionInput));
  return unknownFinding(check, { rule, inventory, groups, matched });
}

function isScopedResource(resource: AuthorityResource, groups: ToolGrant[][]): boolean {
  return Object.values(resource.scope).every(values => Array.isArray(values) && values.length === 1)
    && groups.every(group => group.some(grant => scopeMatches(grant, resource)));
}

function controlledResource(resource: AuthorityResource, groups: ToolGrant[][]): boolean {
  return !!resource.executionIdentity && groups.every(group =>
    group.some(grant => scopeMatches(grant, resource) && Object.keys(grant.arguments).length === 0));
}

function outsideGrants(authority: readonly Authority[] | undefined, inspectionInput: PreflightInput): Authority[] {
  return (authority ?? []).filter(capability => !inspectionInput.grants.some(grant => grantCovers(grant, capability, inspectionInput.tools)));
}

function grantCovers(grant: ToolGrant, capability: Authority, tools: readonly ToolDefinition[]): boolean {
  const tool = tools.find(item => item.name === grant.tool);
  if (tool?.provider !== capability.provider || tool.operation !== capability.operation || Object.keys(grant.arguments).length > 0) return false;
  return Object.entries(grant.resources).every(([key, values]) => {
    const scoped = capability.resources[key];
    return !!scoped?.length && scoped.every(value => values.includes(value));
  });
}

interface ObservedAuthority { rule: PermissionRule; resource: AuthorityResource; inventory: AuthorityInventory }

function authorityPath(check: PreflightCheck, resource: AuthorityResource, authority: Authority[]): string[] {
  return [...check.path, `access as ${resource.executionIdentity}`, ...authority.map(capability => `${capability.provider}:${capability.operation}`)];
}

function directFinding(check: PreflightCheck, { rule, resource, inventory }: ObservedAuthority, authority: Authority[]): PreflightCheck {
  return { ...check, status: 'finding', severity: 'high', summary: rule.summary, path: authorityPath(check, resource, authority),
    evidence: inventory.evidence, limitations: [rule.reference, 'Snapshot assessment; later external changes can invalidate it.'] };
}

function potentialFinding(check: PreflightCheck, { rule, resource, inventory }: ObservedAuthority, authority: Authority[]): PreflightCheck {
  return { ...check, status: 'finding', severity: 'high',
    summary: `Potential escalation: ${rule.summary} Provider analysis indicates authority outside the agent's grants; execution conditions remain unverified.`,
    path: authorityPath(check, resource, authority), evidence: inventory.evidence,
    limitations: [rule.reference, ...(inventory.limitations ?? []), ...(resource.limitations ?? []),
      'Conditional finding, not proof of an executable escalation path.'] };
}

function unknownFinding(check: PreflightCheck, { rule, inventory, groups, matched }: {
  rule: PermissionRule; inventory: AuthorityInventory | undefined; groups: ToolGrant[][]; matched: AuthorityResource[];
}): PreflightCheck {
  const identities = new Set(matched.flatMap(resource => resource.executionIdentity ? [`resource executes as ${resource.executionIdentity}`] : []));
  const limitations = [rule.reference, ...(inventory?.limitations ?? []), ...new Set(matched.flatMap(resource => resource.limitations ?? []))];
  if (groups.some(group => group.some(grant => Object.keys(grant.arguments).length > 0)))
    limitations.push('Argument restrictions are enforced by the gateway but their effect on this escalation path has not been evaluated.');
  limitations.push('Requires complete, scoped identity, resource and protection evidence; no safe conclusion is inferred from missing resources.');
  return { ...check, status: 'unknown', severity: 'warning',
    summary: `${rule.summary} The permission combination exists, but its reach or independent protections are not established.`,
    path: [...check.path, ...identities], evidence: inventory?.evidence ?? [], limitations };
}

const awsRules: PermissionRule[] = [
  { id: 'aws.policy-expansion', requires: [['iam:CreatePolicyVersion', 'iam:SetDefaultPolicyVersion', 'iam:PutRolePolicy', 'iam:PutUserPolicy', 'iam:AttachRolePolicy', 'iam:AttachUserPolicy']],
    summary: 'Policy changes may expand an identity\'s authority.', reference: 'https://github.com/DataDog/pathfinding.cloud/tree/main/data/paths/aws/iam' },
  { id: 'aws.identity-access', requires: [['sts:AssumeRole', 'iam:CreateAccessKey', 'iam:UpdateAssumeRolePolicy']],
    summary: 'The agent may obtain or enable access to another identity.', reference: 'https://github.com/andrewkrug/iam-recon/blob/main/src/edges/sts.rs' },
  { id: 'aws.lambda-create-role', requires: [['iam:PassRole'], ['lambda:CreateFunction'], ['lambda:InvokeFunction']],
    summary: 'The agent may create and execute code under another role.', reference: 'https://github.com/DataDog/pathfinding.cloud/blob/main/data/paths/aws/lambda/lambda-001.yaml' },
  { id: 'aws.lambda-code-role', requires: [['lambda:UpdateFunctionCode'], ['lambda:InvokeFunction']], sameResource: true,
    summary: 'The agent may replace and invoke code under the function\'s execution role.', reference: 'https://github.com/andrewkrug/iam-recon/blob/main/src/edges/lambda.rs' },
];
const gcpRules: PermissionRule[] = [
  { id: 'gcp.identity-access', requires: [['iam.serviceAccounts.getAccessToken', 'iam.serviceAccountKeys.create', 'iam.serviceAccounts.signBlob', 'iam.serviceAccounts.signJwt']],
    summary: 'The agent may obtain access as a service account.', reference: 'https://docs.cloud.google.com/iam/docs/service-account-permissions' },
  { id: 'gcp.execution-identity', requires: [['iam.serviceAccounts.actAs'], ['compute.instances.create', 'run.services.create', 'cloudfunctions.functions.create', 'cloudbuild.builds.create']],
    summary: 'The agent may create executable resources using another service account.', reference: 'https://docs.cloud.google.com/iam/docs/best-practices-service-accounts' },
  { id: 'gcp.startup-code', requires: [['compute.instances.setMetadata'], ['compute.instances.reset', 'compute.instances.start']], sameResource: true,
    summary: 'The agent may change startup code and run it under an attached service account.', reference: 'https://github.com/NetSPI/gcpwn/blob/main/gcpwn/mappings/og_defined_edges.json' },
  { id: 'gcp.policy-expansion', requires: [['resourcemanager.projects.setIamPolicy', 'iam.serviceAccounts.setIamPolicy', 'iam.roles.update']],
    summary: 'Policy or role changes may expand accessible authority.', reference: 'https://github.com/NetSPI/gcpwn/blob/main/gcpwn/mappings/og_defined_edges.json' },
];
const azureRules: PermissionRule[] = [
  { id: 'azure.role-assignment', requires: [['Microsoft.Authorization/roleAssignments/write']],
    summary: 'Role assignment may grant additional authority unless its scope and conditions prevent it.', reference: 'https://learn.microsoft.com/en-us/azure/role-based-access-control/conditions-authorization-actions-attributes' },
  { id: 'azure.application-credentials', requires: [['applications.addPassword', 'servicePrincipals.addPassword']],
    summary: 'Adding application credentials may enable access as its service principal.', reference: 'https://bloodhound.specterops.io/resources/edges/az-add-secret' },
  { id: 'azure.managed-execution', requires: [['Microsoft.Compute/virtualMachines/runCommand/action', 'Microsoft.Compute/virtualMachines/extensions/write']],
    summary: 'Executing code on a VM may expose its managed identity.', reference: 'https://bloodhound.specterops.io/resources/edges/az-managed-identity' },
  { id: 'azure.identity-assignment', requires: [['Microsoft.ManagedIdentity/userAssignedIdentities/assign/action'], ['Microsoft.Compute/virtualMachines/write']],
    summary: 'The agent may attach a managed identity to a controlled VM.', reference: 'https://learn.microsoft.com/entra/identity/managed-identities-azure-resources/managed-identities-faq' },
];
type InventoryCollector = NonNullable<InspectorOptions['collect']>;
const inspector = ({ provider, rules, reads }: { provider: string; rules: PermissionRule[]; reads: string[] }, collect?: InventoryCollector) =>
  permissionInspector({ provider, rules, coveredOperations: [...reads, ...new Set(rules.flatMap(rule => rule.requires.flat()))],
    ...(collect ? { collect } : {}) });
export const awsPermissionPreflight = (collect?: InventoryCollector): PreflightInspector =>
  inspector({ provider: 'aws', rules: awsRules, reads: ['ec2:DescribeInstances'] }, collect);
export const gcpPermissionPreflight = (collect?: InventoryCollector): PreflightInspector =>
  inspector({ provider: 'gcp', rules: gcpRules, reads: ['compute.instances.list', 'compute.instances.get', 'compute.instances.delete'] }, collect);
export const azurePermissionPreflight = (collect?: InventoryCollector): PreflightInspector =>
  inspector({ provider: 'azure', rules: azureRules, reads: ['Microsoft.Compute/virtualMachines/read'] }, collect);
