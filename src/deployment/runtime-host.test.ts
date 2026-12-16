import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stringify } from 'yaml';
import { compileConfiguration, type RuntimeConfiguration } from '../configuration/runtime-configuration.js';
import { fixture } from '../../test/runtime-fixture.js';
import { declaration } from '../../test/deployment/deployment-fixtures.js';
import { compileDeployment } from './compile-deployment.js';
import { runtimeHost } from './runtime-host.js';

const cli = (...args: string[]) => spawnSync(process.execPath,
  ['--import', import.meta.resolve('tsx'), fileURLToPath(new URL('./cli.ts', import.meta.url)), ...args], { encoding: 'utf8' });

function hostedRuntime(): RuntimeConfiguration {
  const { provider, infrastructure, providerConfiguration } = declaration('aws');
  const configuration = fixture();
  return { ...configuration, id: 'release_notes', revision: '13', environment: { ...configuration.environment, hosting: { provider, infrastructure, providerConfiguration,
    executorImage: `example/executor@sha256:${'b'.repeat(64)}`, ssh: { user: 'operator', identityFile: '/private/key', knownHostsFile: '/private/hosts' } } as never } };
}

function workingDirectory(testContext: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'runtime-host-'));
  testContext.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('one YAML file compiles to the same host as its separate declaration', testContext => {
  const root = workingDirectory(testContext);
  const file = join(root, 'release-notes.yaml');
  writeFileSync(file, stringify(hostedRuntime()));
  const result = cli('compile', file, '--output-directory', join(root, 'compiled'), '--format', 'json');
  assert.equal(result.status, 0, result.stderr);
  const compiled = compileConfiguration(hostedRuntime());
  const separate = compileDeployment({ ...declaration('aws'), id: 'release-notes' });
  assert.deepEqual(JSON.parse(result.stdout), { provider: 'aws', configurationDigest: separate.configurationDigest,
    runtime: 'release_notes', revision: '13', setupDigest: compiled.setupDigest });
  assert.equal(readFileSync(join(root, 'compiled', 'main.tf.json'), 'utf8'), separate.files['main.tf.json']);
  // The agent's instructions and the operator's key paths stay out of the infrastructure.
  assert.doesNotMatch(readFileSync(join(root, 'compiled', 'main.tf.json'), 'utf8'), /private\/key|Make the requested change/);
});

test('a separate host declaration still compiles, as JSON or YAML', testContext => {
  const root = workingDirectory(testContext);
  for (const [name, text] of [['host.json', JSON.stringify(declaration('gcp'))], ['host.yaml', stringify(declaration('gcp'))]] as const) {
    writeFileSync(join(root, name), text);
    const result = cli('compile', join(root, name), '--output-directory', join(root, `from-${name}`), '--format', 'json');
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { provider: 'gcp', configurationDigest: compileDeployment(declaration('gcp')).configurationDigest });
  }
});

test('a configuration error names its line and compiles nothing', testContext => {
  const root = workingDirectory(testContext);
  const file = join(root, 'runtime.yaml');
  writeFileSync(file, stringify({ ...hostedRuntime(), revision: 13 }));
  const result = cli('compile', file, '--output-directory', join(root, 'compiled'));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Invalid configuration \(.+\) at line 3/);
  assert.throws(() => readFileSync(join(root, 'compiled', 'main.tf.json')), /ENOENT/);
});

test('a runtime without its own machine says why there is nothing to compile', () => {
  assert.throws(() => runtimeHost(compileConfiguration(fixture())), /hosted on GitHub Actions, which provides the machine/);
  assert.throws(() => runtimeHost(compileConfiguration({ ...hostedRuntime(), id: '9-lives' })), /"9-lives" cannot name a host/);
});
