import assert from 'node:assert/strict';
import { test } from 'node:test';
import { azureEvidenceCollector } from './azure-evidence.js';
import { authorityTestSession } from '../../../test/fixtures/authority-test-session.js';
import { admitToolSession, preflightTools } from '../tool-preflight.js';
import { azurePermissionPreflight } from '../provider-inspectors.js';

test('Azure reads the exact VM and strips unrelated properties and errors', async () => {
  const id = '/subscriptions/12345678-1234-1234-1234-123456789012/resourceGroups/test/providers/Microsoft.Compute/virtualMachines/worker';
  const { input } = authorityTestSession('azure', ['Microsoft.Compute/virtualMachines/runCommand/action'], { resourceId: [id] });
  const principalId = '87654321-1234-1234-1234-123456789012';
  const collect = azureEvidenceCollector({ token: async () => 'reader-key', fetch: async (url, init) => {
    if (new URL(String(url)).pathname.endsWith('/denyAssignments') || new URL(String(url)).pathname.endsWith('/roleAssignments')) return Response.json({ value: [] });
    assert.equal(String(url), `https://management.azure.com${id}?api-version=2024-11-01`);
    assert.equal(init?.redirect, 'error');
    return Response.json({ id, identity: { principalId }, properties: { private: 'discard-this' } });
  } });
  const inventory = await collect(input);
  assert.equal(inventory.resources[0]?.executionIdentity, principalId);
  assert.equal(inventory.complete, false);
  assert.ok(!JSON.stringify(inventory).includes('discard-this'));
  const failure = await azureEvidenceCollector({ token: async () => { throw Error('secret-error'); } })(input);
  assert.deepEqual(failure.resources, []);
  assert.ok(!JSON.stringify(failure).includes('secret-error'));
});

test('Azure collector follows VM identity to scoped RBAC and refuses unresolved deny assignments', async () => {
  const subscription = '/subscriptions/12345678-1234-1234-1234-123456789012';
  const id = `${subscription}/resourceGroups/test/providers/Microsoft.Compute/virtualMachines/worker`;
  const principal = '87654321-1234-1234-1234-123456789012';
  const role = `${subscription}/providers/Microsoft.Authorization/roleDefinitions/00000000-0000-0000-0000-000000000003`;
  const { session, input } = authorityTestSession('azure', ['Microsoft.Compute/virtualMachines/runCommand/action'], { resourceId: [id] });
  const evidence = managedIdentityEvidence({ subscription, id, principal, role });
  const inspect = () => preflightTools(session, { record: false, signal: input.signal, inspectors: [azurePermissionPreflight(evidence.collect)] });
  assertManagedExecutionFinding(session, await inspect());
  evidence.addDenyAssignment();
  const denied = await inspect();
  assert.equal(denied.checks.find(item => item.id === 'azure.managed-execution')!.status, 'unknown');
});

function assertManagedExecutionFinding(session: Parameters<typeof admitToolSession>[0], report: Awaited<ReturnType<typeof preflightTools>>): void {
  const check = report.checks.find(item => item.id === 'azure.managed-execution')!;
  assert.equal(check.status, 'finding');
  assert.ok(check.summary.startsWith('Potential escalation'));
  assert.ok(check.path.includes('azure:Microsoft.Compute/virtualMachines/delete'));
  assert.throws(() => admitToolSession(session, report), /PREFLIGHT_REQUIREMENT_UNMET/);
}

function managedIdentityEvidence({ subscription, id, principal, role }: {
  subscription: string; id: string; principal: string; role: string;
}) {
  let deny = false;
  const collect = azureEvidenceCollector({ token: async () => 'reader', fetch: async (url, init) => {
    const target = new URL(String(url));
    assert.equal(target.origin, 'https://management.azure.com');
    assert.equal(init?.method, 'GET');
    assert.equal(init?.redirect, 'error');
    if (target.pathname === id) return Response.json({ id, identity: { principalId: principal } });
    if (target.pathname.endsWith('/denyAssignments')) return Response.json({ value: deny ? [{ properties: { scope: id } }] : [] });
    if (target.pathname.endsWith('/roleAssignments')) return Response.json({ value: [{ properties: { principalId: principal, scope: subscription, roleDefinitionId: role } }] });
    assert.equal(target.pathname, role);
    return Response.json({ id: role, properties: { permissions: [{ actions: ['Microsoft.Compute/virtualMachines/delete'], notActions: [] }] } });
  } });
  return { collect, addDenyAssignment() { deny = true; } };
}
