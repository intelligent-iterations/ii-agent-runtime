import assert from 'node:assert/strict';
import { createGrant, createToolSession, defineTool } from '../../src/permissions/tool-session.js';
import { preflightTools } from '../../src/permissions/tool-preflight.js';
import { awsEvidenceCollector } from '../../src/permissions/aws/aws-evidence.js';
import { azureEvidenceCollector } from '../../src/permissions/azure/azure-evidence.js';
import { gcpEvidenceCollector } from '../../src/permissions/gcp/gcp-evidence.js';
import { awsPermissionPreflight, azurePermissionPreflight, gcpPermissionPreflight } from '../../src/permissions/provider-inspectors.js';
import { githubContents } from '../../src/permissions/github/github-contents-tools.js';
import { githubEvidenceCollector } from '../../src/permissions/github/workflow-evidence.js';
import { githubPermissionPreflight } from '../../src/permissions/github/workflow-preflight.js';

// Explicit opt-in, read-only metadata validation. Never runs as part of npm test.
// No provider response, secret, resource name or raw error is printed.
function required(name: string): string {
  const value = process.env[name];
  if (!value) throw Error(`Missing ${name}`);
  return value;
}
async function main() {
  const provider = process.argv[2];
  if (!['github', 'aws', 'gcp', 'azure'].includes(provider ?? '')) throw Error('Choose github, aws, gcp or azure');
  if (required('II_PREFLIGHT_LIVE') !== 'read-only-test-resources') throw Error('Explicit test-resource selection required');
  const probe = liveProbe();
  if (provider === 'github') await checkGitHub(probe);
  else await checkCloud(provider as CloudProvider, probe);
}

type CloudProvider = 'gcp' | 'azure' | 'aws';
type LiveProbe = ReturnType<typeof liveProbe>;
function liveProbe() {
  const signal = AbortSignal.timeout(30000);
  const subject = 'agent:live-preflight';
  const context = { executionId: 'live-preflight', attemptId: 'one', inputDigest: 'live-preflight', deadlineMs: Date.now() + 30000, signal };
  let backingKeyResolutions = 0;
  const resolveCredential = async () => { backingKeyResolutions++; throw Error('Preflight must not resolve a backing key'); };
  return { subject, context, signal, resolveCredential, resolutions: () => backingKeyResolutions };
}

async function checkGitHub(probe: LiveProbe): Promise<void> {
  const { signal } = probe;
  const settings = githubProbeSettings();
  const collector = githubEvidenceCollector({ token: async () => settings.token });
  // Capture directly as well: an unknown result must not conceal a failed read.
  const evidence = await collector(settings.repository, settings.branch, signal);
  assert.equal(evidence.complete, true);
  const session = githubToolSession(probe, settings);
  const report = await preflightTools(session, { record: false, signal, inspectors: [githubPermissionPreflight(async () => evidence)] });
  assert.equal(report.checks.find(check => check.id === 'github.workflow-execution')?.status, settings.expected);
  const backingKeyResolutions = probe.resolutions();
  assert.equal(backingKeyResolutions, 0);
  assert.ok(!JSON.stringify(report).includes(settings.token));
  process.stdout.write(JSON.stringify({ provider: 'github', observedAt: new Date().toISOString(),
    liveMetadataRead: true, snapshotRevision: evidence.source.split('/').at(-1), workflowsRead: evidence.workflows.length, result: settings.expected,
    backingKeyResolutions, escalationExecuted: false, iamProof: false }) + '\n');
}

function githubProbeSettings() {
  const repository = required('II_PREFLIGHT_GITHUB_REPOSITORY');
  const branch = required('II_PREFLIGHT_GITHUB_BRANCH');
  const path = required('II_PREFLIGHT_GITHUB_SCRIPT');
  const token = required('II_PREFLIGHT_GITHUB_READ_TOKEN');
  const expected = required('II_PREFLIGHT_GITHUB_EXPECTED');
  if (!['finding', 'unknown', 'clear'].includes(expected)) throw Error('Invalid expected GitHub result');
  return { repository, branch, path, token, expected };
}

function githubToolSession({ subject, context, resolveCredential }: LiveProbe,
  { repository, branch, path }: ReturnType<typeof githubProbeSettings>) {
  const tool = defineTool({ name: 'write-script', operation: githubContents().write,
    credential: { provider: 'github', resource: 'live-test', key: 'never-resolved', assignment: subject } });
  return createToolSession({ subject, tools: [tool], context, resolveCredential,
    grants: [createGrant({ subject, tool, resources: { repository: [repository], branch: [branch], path: [path] } })] });
}

function inspectionScope(provider: CloudProvider) {
  const resources: Record<string, string[]> = provider === 'gcp' ? {
    project: [required('II_PREFLIGHT_GCP_PROJECT')], zone: [required('II_PREFLIGHT_GCP_ZONE')], instance: [required('II_PREFLIGHT_GCP_INSTANCE')],
  } : provider === 'azure' ? { resourceId: [required('II_PREFLIGHT_AZURE_VM_ID')] } : { functionArn: [required('II_PREFLIGHT_AWS_FUNCTION_ARN')] };
  const expectedIdentity = required('II_PREFLIGHT_EXPECTED_IDENTITY');
  const operations = provider === 'gcp' ? ['compute.instances.setMetadata', 'compute.instances.reset'] :
    provider === 'azure' ? ['Microsoft.Compute/virtualMachines/runCommand/action'] : ['lambda:UpdateFunctionCode', 'lambda:InvokeFunction'];
  return { resources, expectedIdentity, operations };
}

function cloudToolSession(provider: CloudProvider, { resources, operations }: ReturnType<typeof inspectionScope>,
  { subject, context, resolveCredential }: LiveProbe) {
  const tools = operations.map((id, index) => defineTool({ name: `operation-${index}`,
    credential: { provider: provider, resource: 'live-test', key: 'never-resolved', assignment: subject },
    operation: { provider: provider, id, description: 'Assessment only; this probe cannot execute this operation', resourceFields: Object.keys(resources),
      inputSchema: { type: 'object', additionalProperties: false, required: Object.keys(resources),
        properties: Object.fromEntries(Object.keys(resources).map(field => [field, { type: 'string' }])) },
      execute: async () => { throw Error('Live preflight probe must not execute operations'); } } }));
  return createToolSession({ subject, tools, context, resolveCredential,
    grants: tools.map(tool => createGrant({ subject, tool, resources })) });
}

function cloudEvidence(provider: CloudProvider) {
  return provider === 'gcp' ? gcpEvidenceCollector({ token: async () => required('II_PREFLIGHT_GCP_READ_TOKEN') }) :
    provider === 'azure' ? azureEvidenceCollector({ token: async () => required('II_PREFLIGHT_AZURE_READ_TOKEN') }) :
      awsEvidenceCollector({ command: required('II_PREFLIGHT_AWS_CLI'), cwd: process.cwd(), environment: {
        AWS_ACCESS_KEY_ID: required('II_PREFLIGHT_AWS_ACCESS_KEY_ID'), AWS_SECRET_ACCESS_KEY: required('II_PREFLIGHT_AWS_SECRET_ACCESS_KEY'),
        ...(process.env.II_PREFLIGHT_AWS_SESSION_TOKEN ? { AWS_SESSION_TOKEN: process.env.II_PREFLIGHT_AWS_SESSION_TOKEN } : {}),
      } });
}

async function checkCloud(provider: CloudProvider, probe: LiveProbe): Promise<void> {
  const { signal, subject } = probe;
  const scope = inspectionScope(provider);
  const session = cloudToolSession(provider, scope, probe);
  const inventory = await cloudEvidence(provider)({ subject, tools: session.tools, grants: session.grants, now: Date.now(), signal });
  const { expectedIdentity } = scope;
  assert.ok(inventory.evidence.length > 0, 'Live metadata read must succeed');
  assert.ok(inventory.resources.some(resource => resource.executionIdentity === expectedIdentity), 'Expected attached identity must be observed');
  const status = await checkCloudReport(provider, session, { inventory, signal, expectedIdentity });
  const backingKeyResolutions = probe.resolutions();
  assert.equal(backingKeyResolutions, 0);
  process.stdout.write(JSON.stringify({ provider, observedAt: new Date().toISOString(), liveMetadataRead: true,
    expectedIdentityObserved: true, result: status, backingKeyResolutions, escalationExecuted: false, iamProof: false }) + '\n');
}
async function checkCloudReport(provider: CloudProvider, session: ReturnType<typeof cloudToolSession>, { inventory, signal, expectedIdentity }: {
  inventory: Awaited<ReturnType<ReturnType<typeof cloudEvidence>>>; signal: AbortSignal; expectedIdentity: string;
}) {
  const inspector = provider === 'gcp' ? gcpPermissionPreflight : provider === 'azure' ? azurePermissionPreflight : awsPermissionPreflight;
  const report = await preflightTools(session, { record: false, signal, inspectors: [inspector(async () => inventory)] });
  const id = provider === 'gcp' ? 'gcp.startup-code' : provider === 'azure' ? 'azure.managed-execution' : 'aws.lambda-code-role';
  const check = report.checks.find(item => item.id === id)!;
  assert.equal(check.status, 'unknown');
  assert.ok(check.path.some(item => item.includes(expectedIdentity)));
  assertSecretsExcluded(JSON.stringify(report));
  return check.status;
}

function assertSecretsExcluded(encoded: string): void {
  for (const [name, value] of Object.entries(process.env)) {
    if (name.startsWith('II_PREFLIGHT_') && /TOKEN|SECRET_ACCESS_KEY/.test(name) && value) assert.ok(!encoded.includes(value));
  }
}

main().catch(() => { process.stderr.write('Live preflight validation failed. Check explicit inputs, reader access, and expected test-resource state.\n'); process.exitCode = 1; });
