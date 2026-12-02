import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync, realpathSync, linkSync, readdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadExecutionInputsArtifact, saveExecutionInputsArtifact } from './execution-artifacts.js';
import { compileExecutionInputs } from '../configuration/execution-inputs.js';
import { inputs } from '../../test/execution-input-fixture.js';

function artifactRoot(testContext: TestContext): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'execution-input-test-')));
  const owner = randomUUID(); writeFileSync(join(root, '.test-owner'), owner, { flag: 'wx' });
  testContext.after(() => { assert.equal(readFileSync(join(root, '.test-owner'), 'utf8'), owner); rmSync(root, { recursive: true }); });
  return root;
}

test('retained input artifacts are unique and require an independently trusted identity', testContext => {
  const root = artifactRoot(testContext);
  const input = inputs(), compiled = compileExecutionInputs(input);
  const before = readdirSync(root);
  assert.throws(() => saveExecutionInputsArtifact(root, input, { secretValues: ['Implement the approved change.'] }));
  assert.deepEqual(readdirSync(root), before, 'secret rejection happens before filesystem effects');
  const directory = saveExecutionInputsArtifact(root, input);
  const another = saveExecutionInputsArtifact(root, input);
  assert.notEqual(another, directory);
  assert.deepEqual(loadExecutionInputsArtifact(another, compiled.artifactDigest, 1048576), compiled);
  const request = { expectedArtifactDigest: compiled.artifactDigest, maxBytes: 1_048_576 };
  assert.deepEqual(loadExecutionInputsArtifact(directory, request), compiled);
  assert.throws(() => loadExecutionInputsArtifact(directory, { ...request, maxBytes: 5 }));
  assert.throws(() => loadExecutionInputsArtifact(directory, { ...request, expectedArtifactDigest: `sha256:${'0'.repeat(64)}` }));
});

test('retained input artifacts reject changed, missing, or redirected files', testContext => {
  const root = artifactRoot(testContext);
  const input = inputs();
  const compiled = compileExecutionInputs(input);
  const directory = saveExecutionInputsArtifact(root, input);
  const load = () => loadExecutionInputsArtifact(directory, { expectedArtifactDigest: compiled.artifactDigest, maxBytes: 1_048_576 });
  const canonical = join(directory, 'canonical.json');
  writeFileSync(canonical, compiled.canonical + ' ');
  assert.throws(load, /INTEGRITY/);
  writeFileSync(canonical, compiled.canonical);
  const manifestFile = join(directory, 'manifest.json');
  const originalManifest = readFileSync(manifestFile, 'utf8');
  const manifest = JSON.parse(originalManifest); manifest.inputDigest = `sha256:${'0'.repeat(64)}`;
  writeFileSync(manifestFile, JSON.stringify(manifest));
  assert.throws(load, /IDENTITY/);
  writeFileSync(manifestFile, originalManifest);
  const saved = join(directory, 'saved.json'); renameSync(canonical, saved);
  assert.throws(load);
  symlinkSync(saved, canonical);
  assert.throws(load);
  rmSync(canonical); linkSync(saved, canonical);
  assert.throws(load, /Invalid artifact/);
});
