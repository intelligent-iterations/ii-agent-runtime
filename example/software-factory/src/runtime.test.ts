import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compileConfiguration as compileRuntime, saveConfigurationArtifact, loadConfigurationArtifact } from '@intelligent-iterations/ii-agent-runtime/runtime';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compileFactoryConfiguration, compileFactoryRuntime } from './runtime.js';
import { fixture } from '../test/pipeline-fixture.js';

test('app approval and GitHub source are separated from the persisted runtime configuration', testContext => {
  const input = fixture();
  const compiled = compileFactoryRuntime(input);
  const approved = compileFactoryRuntime({ ...input, launchPolicy: { mode: 'maintainer-approval', minimumPermission: 'write', label: 'agent:run' } });
  assert.notEqual(compiled.setupDigest, approved.setupDigest);
  assert.notEqual(compiled.artifactDigest, approved.artifactDigest);
  assert.equal(compiled.runtime.artifactDigest, approved.runtime.artifactDigest);
  const { launchPolicy: _launchPolicy, source, ...infrastructure } = input;
  assert.deepEqual(compiled.runtime, compileRuntime(infrastructure));
  assert.throws(() => compileRuntime({ ...infrastructure, source }), /SCHEMA/);
  assert.equal(compiled.artifactDigest, 'sha256:01ab2de420094f4dc2748e4f31a731bf7f9e36508298fe4d49e579046f1d2f22');
  assert.throws(() => compileRuntime(input), /SCHEMA/);
  assert.throws(() => compileFactoryRuntime({ ...input, launchPolicy: { mode: 'maintainer-approval', minimumPermission: 'write' } }), /SCHEMA/);
  assert.throws(() => compileFactoryRuntime({ ...input, launchPolicy: { ...input.launchPolicy, ignored: true } }), /SCHEMA/);
  const parentDirectory = realpathSync(mkdtempSync(join(tmpdir(), 'factory-infrastructure-')));
  testContext.after(() => rmSync(parentDirectory, { recursive: true }));
  const path = saveConfigurationArtifact(parentDirectory, compiled.runtime.configuration);
  const loaded = loadConfigurationArtifact(path, compiled.runtime.artifactDigest, 1048576);
  assert.deepEqual(loaded, compiled.runtime);
});

test('factory repository selection changes app identity independently of the runtime artifact', () => {
  const settings = fixture();
  const original = compileFactoryRuntime(settings);
  const otherSource = {
    ...settings.source,
    repository: 'EXAMPLE/OTHER',
    appId: 300,
    installationId: 400,
    additionalRepositories: [
      { repository: 'EXAMPLE/Z', permissions: { contents: 'read' as const } },
      { repository: 'example/a', permissions: { issues: 'write' as const } },
    ],
  };
  const changed = compileFactoryRuntime({ ...settings, source: otherSource });
  assert.notEqual(changed.setupDigest, original.setupDigest);
  assert.notEqual(changed.artifactDigest, original.artifactDigest);
  assert.deepEqual(changed.runtime, original.runtime);
  assert.equal(changed.configuration.source.repository, 'example/other');
  assert.deepEqual(changed.configuration.source.additionalRepositories.map(grant => grant.repository), ['example/a', 'example/z']);
  otherSource.additionalRepositories.reverse();
  assert.equal(compileFactoryRuntime({ ...settings, source: otherSource }).canonical, changed.canonical);
});

test('the example validates app installation settings and same-owner repository grants', () => {
  const settings = fixture();
  const { source, ...rest } = settings;
  const { installationId: _installationId, ...withoutInstallation } = source;
  assert.throws(() => compileFactoryConfiguration(rest), /\(SCHEMA\) at \/source/);
  for (const invalid of [
    { ...source, privateKey: 'sentinel-example-value' },
    { ...source, appId: 0 },
    withoutInstallation,
    { ...source, permissions: {} },
    { ...source, provider: 'gitlab' },
  ]) assert.throws(() => compileFactoryConfiguration({ ...settings, source: invalid }), /SCHEMA/);
  const grant = (repository: string) => ({ repository, permissions: { contents: 'read' } });
  const withGrant = (repository: string) => ({ ...settings, source: { ...source, additionalRepositories: [grant(repository)] } });
  assert.throws(() => compileFactoryConfiguration(withGrant('EXAMPLE/PROJECT')), /DUPLICATE_REPOSITORY/);
  assert.throws(() => compileFactoryConfiguration(withGrant('other/private')), /INSTALLATION_OWNER/);
});
