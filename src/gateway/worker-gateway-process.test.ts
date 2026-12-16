import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createGrant, createToolSession, defineTool } from '../permissions/tool-session.js';
import { admitToolSession, preflightTools } from '../permissions/tool-preflight.js';
import { gcpCompute } from '../permissions/gcp/gcp-compute-tools.js';
import { gcpPermissionPreflight } from '../permissions/provider-inspectors.js';
import { openWorkerGateway } from './worker-gateway.js';

test('a separate stock Node process receives only a tool handle; independent HTTP observer sees only allowed requests', async testContext => {
  const key = `test-only-admin-${randomBytes(24).toString('hex')}`;
  const { observed, provider } = await observeComputeRequests(testContext);
  const { gateway, report } = await openComputeGateway(testContext, provider, key);
  const { output, errors } = await runWorkerProcess(testContext, gateway);
  const result = JSON.parse(output);
  assert.deepEqual(result.results.map((item: any) => item.status), [200, 403, 403]);
  assert.deepEqual(observed, [{ path: '/compute/v1/projects/project-a/zones/zone-a/instances', authorization: `Bearer ${key}` }]);
  const leaks = (text: string) => text.includes(key) || text.includes(Buffer.from(key).toString('base64'));
  assert.equal(leaks(JSON.stringify({ planted: key })), true, 'validate the detector with a planted positive');
  assert.equal(leaks(output + errors + JSON.stringify(report) + JSON.stringify(gateway.snapshot())), false);
});

async function observeComputeRequests(testContext: TestContext) {
  const observed: { path: string; authorization: string | undefined }[] = [];
  const upstream = createServer((request, response) => {
    observed.push({ path: request.url!, authorization: request.headers.authorization });
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ items: [{ name: 'vm-a' }] }));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  testContext.after(async () => { upstream.closeAllConnections(); await new Promise<void>(resolve => upstream.close(() => resolve())); });
  const address = upstream.address();
  assert.ok(address && typeof address !== 'string');
  const provider = gcpCompute({ fetch: (url, init) => {
    const target = new URL(String(url));
    return fetch(`http://127.0.0.1:${address.port}${target.pathname}${target.search}`, init);
  } });
  return { observed, provider };
}

async function openComputeGateway(testContext: TestContext, provider: ReturnType<typeof gcpCompute>, key: string) {
  const tool = defineTool({ name: 'compute-list', operation: provider.listInstances,
    credential: { provider: 'gcp', resource: 'compute', key: 'admin-reference', assignment: 'agent:read' } });
  const controller = new AbortController();
  const session = createToolSession({ subject: 'agent:read', tools: [tool],
    grants: [createGrant({ subject: 'agent:read', tool, resources: { project: ['project-a'], zone: ['zone-a'] } })],
    context: { executionId: 'test-run', attemptId: 'attempt', inputDigest: 'sha256:test', deadlineMs: Date.now() + 30000, signal: controller.signal },
    resolveCredential: async () => ({ values: { accessToken: key }, expiresAt: Date.now() + 30000 }) });
  const report = await preflightTools(session, { record: false, inspectors: [gcpPermissionPreflight()], signal: controller.signal });
  admitToolSession(session, report);
  const gateway = await openWorkerGateway({ address: '127.0.0.1', grants: [], tools: session, signal: controller.signal,
    model: { respond: async () => { throw Error('No model in this test'); } } });
  testContext.after(() => gateway.close());
  return { gateway, report };
}

async function runWorkerProcess(testContext: TestContext, gateway: { endpoint: string; token: string }) {
  const script = `
    const headers = {authorization: 'Bearer ' + process.env.TOOL_HANDLE};
    const call = async (name, project) => {
      const result = await fetch(process.env.TOOL_ENDPOINT + '/tools/' + name, {
        method: 'POST', headers, body: JSON.stringify({project, zone:'zone-a'})
      });
      return {status: result.status, body: await result.text()};
    };
    const results = [await call('compute-list','project-a'), await call('compute-list','project-b'), await call('compute-delete','project-a')];
    console.log(JSON.stringify({environment: process.env, results}));
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    env: { TOOL_ENDPOINT: gateway.endpoint, TOOL_HANDLE: gateway.token }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  testContext.after(() => { if (child.exitCode === null) child.kill(); });
  let output = ''; let errors = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { errors += chunk; });
  const [code] = await once(child, 'exit');
  assert.equal(code, 0, errors);
  return { output, errors };
}
