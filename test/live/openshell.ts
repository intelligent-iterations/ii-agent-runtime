import { dockerTofuTarget } from '../../src/execution/docker/docker-tofu-target.js';
import { executionServices } from '../../src/execution/execution-services.js';
import { proveNetwork, proveCredentialSeparation } from './conformance.js';
import { workerResources } from '../../src/execution/worker-resources.js';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { openshellTarget } from '../../src/execution/openshell/openshell-target.js';
import { compileConfiguration } from '../../src/configuration/runtime-configuration.js';
import { runTrustedProcess } from '../../src/execution/host-process/trusted-process.js';
import { fixture } from '../runtime-fixture.js';

const parentDirectory = realpathSync(mkdtempSync(join(tmpdir(), 'openshell-live-')));
const provider = process.env.TEST_EXECUTION_PROVIDER ?? 'openshell';
assert.ok(['docker', 'openshell'].includes(provider));
const target = provider === 'docker' ? dockerTofuTarget({ parent: parentDirectory, executablePath: process.env.PATH!, services: executionServices }) : openshellTarget({ parent: parentDirectory, executablePath: process.env.PATH!,
  ...(process.env.OPENSHELL_TEST_GATEWAY_ADDRESS ? { host: { gatewayAddress: process.env.OPENSHELL_TEST_GATEWAY_ADDRESS } } : {}), process: async request => {
  const output = await runTrustedProcess(request);
  return output;
} });
const config = fixture();
const compiled = compileConfiguration({ ...config, environment: { ...config.environment, provider: provider as 'docker' | 'openshell', cpu: 1, memoryMiB: 1024,
  image: 'node:22-bookworm-slim@sha256:43ac6c60b8f89723f746e8a92ce91abd5017e627ce1ddfe4238355d3a30b772c' } });
const marker = 'synthetic-provider-canary-4fda437ef96c';
let allowed = 0, forbidden = 0, authenticatedUpstreamRequests = 0;
const upstream = createServer((request, response) => {
  if (request.headers.authorization !== `Bearer ${marker}`) { response.writeHead(401); response.end(); return; }
  authenticatedUpstreamRequests++; response.end('accepted');
});
const gateway = createServer((_request, response) => {
  allowed++;
  // The trusted gateway uses the synthetic provider credential; the worker never receives it.
  void fetch(`http://127.0.0.1:${(upstream.address() as { port: number }).port}/`, {
    headers: { Authorization: `Bearer ${marker}` }, signal: AbortSignal.timeout(3000),
  }).then(async upstreamResponse => {
    await upstreamResponse.text();
    if (!upstreamResponse.ok) throw Error('Synthetic upstream refused gateway credential');
    response.writeHead(200, { 'Content-Type': 'text/event-stream' }); response.write('data: first\n\n');
    setTimeout(() => response.end('data: last\n\n'), 50);
  }).catch(() => { response.writeHead(502); response.end(); });
});
const outside = createServer((_request, response) => { forbidden++; response.end('outside'); });
try {
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const worker = await target.provision(workerResources(compiled));
  const source = join(parentDirectory, 'source'); mkdirSync(source); mkdirSync(join(source, '.git')); writeFileSync(join(source, '.git', 'probe'), 'preserved');
  await worker.load(source);
  const loaded = await worker.run({ command: 'node', args: ['-e', `console.log(require("fs").readFileSync(${JSON.stringify(worker.workspace + '/repository/.git/probe')},"utf8"))`], timeoutMs: 10000, maxOutputBytes: 1000 });
  assert.equal(loaded.trim(), 'preserved');
  const isolation = await worker.isolate();
  await new Promise<void>(resolve => gateway.listen(0, isolation.address, resolve));
  await new Promise<void>(resolve => outside.listen(0, isolation.address, resolve));
  const port = (gateway.address() as { port: number }).port;
  const deniedPort = (outside.address() as { port: number }).port;
  await isolation.connect(port);
  await proveNetwork(worker, `http://${isolation.address}:${port}/`, `http://${isolation.address}:${deniedPort}/`);
  assert.equal(allowed, 1); assert.equal(forbidden, 0);
  assert.equal(authenticatedUpstreamRequests, 1, 'gateway must authenticate to the synthetic provider');
  const credentials = await proveCredentialSeparation(worker, marker);
  await assert.rejects(proveNetwork({ run: request => runTrustedProcess({ ...request, command: process.execPath,
    cwd: parentDirectory, env: { PATH: process.env.PATH! } }) }, `http://${isolation.address}:${port}/`, `http://${isolation.address}:${deniedPort}/`), /outside route must be denied/);
  assert.equal(forbidden, 1, 'outside listener must detect the deliberately unrestricted control');
  console.log(JSON.stringify({ provider, policy: 'verified', sourceGitDirectory: 'preserved', streaming: 'passed', directEgress: 'denied',
    outsideListenerRequestsFromSandbox: 0, unrestrictedControlRejected: true, gatewayProviderCredentialUsed: true, credentials }));
  await isolation.close();
} finally {
  gateway.close(); outside.close(); upstream.close();
  await target.close();
  rmSync(parentDirectory, { recursive: true });
}
console.log(`${provider} target cleanup confirmed`);
