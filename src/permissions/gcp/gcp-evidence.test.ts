import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gcpEvidenceCollector } from './gcp-evidence.js';
import { authorityTestSession } from '../../../test/fixtures/authority-test-session.js';
import { admitToolSession, preflightTools } from '../tool-preflight.js';
import { gcpPermissionPreflight } from '../provider-inspectors.js';

test('GCP collects only granted instances and retains identity evidence without claiming effective authority', async () => {
  const { session, input } = authorityTestSession('gcp', ['compute.instances.setMetadata', 'compute.instances.reset'],
    { project: ['test-project'], zone: ['us-central1-a'], instance: ['worker'] });
  let calls = 0;
  const collect = gcpEvidenceCollector({ token: async () => 'private-reader-key', fetch: async (url, init) => {
    if (new URL(String(url)).hostname === 'policytroubleshooter.googleapis.com') return new Response('{}', { status: 403 });
    calls++;
    assert.equal(String(url), 'https://compute.googleapis.com/compute/v1/projects/test-project/zones/us-central1-a/instances/worker');
    assert.equal(init?.redirect, 'error');
    assert.equal((init?.headers as any).authorization, 'Bearer private-reader-key');
    return Response.json({ name: 'worker', zone: 'https://compute.googleapis.com/compute/v1/projects/test-project/zones/us-central1-a',
      serviceAccounts: [{ email: 'worker@test-project.iam.gserviceaccount.com' }], metadata: { secret: 'discard-this' } });
  } });
  const inventory = await collect(input);
  assert.equal(calls, 1);
  assert.equal(inventory.complete, false);
  assert.equal(inventory.resources[0]?.executionIdentity, 'worker@test-project.iam.gserviceaccount.com');
  assert.ok(!JSON.stringify(inventory).includes('discard-this'));
  assert.ok(!JSON.stringify(inventory).includes('private-reader-key'));
  const report = await preflightTools(session, { record: false, inspectors: [gcpPermissionPreflight(collect)], signal: input.signal });
  const check = report.checks.find(item => item.id === 'gcp.startup-code')!;
  assert.equal(check.status, 'unknown');
  assert.ok(check.path.some(item => item.includes('worker@test-project')));
});

test('GCP automatically assesses the reached service account on the exact instance', async () => {
  const { session, input } = authorityTestSession('gcp', ['compute.instances.setMetadata', 'compute.instances.reset'],
    { project: ['test-project'], zone: ['us-central1-a'], instance: ['worker'] });
  let decision = 'CAN_ACCESS';
  const collect = gcpEvidenceCollector({ token: async () => 'reader', fetch: async (url, init) => {
    if (new URL(String(url)).hostname === 'compute.googleapis.com') return Response.json({ name: 'worker',
      zone: 'https://compute.googleapis.com/compute/v1/projects/test-project/zones/us-central1-a',
      serviceAccounts: [{ email: 'worker@test-project.iam.gserviceaccount.com' }] });
    assert.equal(String(url), 'https://policytroubleshooter.googleapis.com/v3/iam:troubleshoot');
    assert.equal(init?.method, 'POST');
    assert.equal(init?.redirect, 'error');
    const { accessTuple } = JSON.parse(String(init?.body));
    assert.equal(accessTuple.principal, 'worker@test-project.iam.gserviceaccount.com');
    assert.equal(accessTuple.fullResourceName, '//compute.googleapis.com/projects/test-project/zones/us-central1-a/instances/worker');
    return Response.json({ accessTuple, overallAccessState: accessTuple.permission === 'compute.instances.delete' ? decision : 'CANNOT_ACCESS' });
  } });
  const inspect = () => preflightTools(session, { record: false, signal: input.signal, inspectors: [gcpPermissionPreflight(collect)] });
  const report = await inspect();
  const check = report.checks.find(item => item.id === 'gcp.startup-code')!;
  assert.equal(check.status, 'finding');
  assert.ok(check.path.includes('gcp:compute.instances.delete'));
  assert.ok(check.summary.startsWith('Potential escalation'));
  assert.throws(() => admitToolSession(session, report), /PREFLIGHT_REQUIREMENT_UNMET/);
  const alreadyGranted = authorityTestSession('gcp', ['compute.instances.setMetadata', 'compute.instances.reset', 'compute.instances.delete'],
    { project: ['test-project'], zone: ['us-central1-a'], instance: ['worker'] });
  const withinGrants = await preflightTools(alreadyGranted.session, { record: false, signal: input.signal, inspectors: [gcpPermissionPreflight(collect)] });
  assert.equal(withinGrants.checks.find(item => item.id === 'gcp.startup-code')!.status, 'unknown', 'Authority already granted is not an escalation finding');
  decision = 'UNKNOWN_CONDITIONAL';
  assert.equal((await inspect()).checks.find(item => item.id === 'gcp.startup-code')!.status, 'unknown');
});

test('cloud collection does not expand read-only grants, invalid paths, or oversized grant products', async () => {
  let calls = 0;
  const collect = gcpEvidenceCollector({ token: async () => { calls++; return 'key'; } });
  for (const input of [
    authorityTestSession('gcp', ['compute.instances.get'], { project: ['test'], zone: ['zone'], instance: ['worker'] }).input,
    authorityTestSession('gcp', ['compute.instances.reset'], { project: ['../other'], zone: ['zone'], instance: ['worker'] }).input,
    authorityTestSession('gcp', ['compute.instances.reset'], { project: ['test'], zone: ['zone'], instance: Array.from({ length: 65 }, (_, index) => `vm-${index}`) }).input,
  ]) assert.deepEqual((await collect(input)).resources, []);
  assert.equal(calls, 0);
});
