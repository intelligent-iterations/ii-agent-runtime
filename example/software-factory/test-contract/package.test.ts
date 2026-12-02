import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fixture } from '../test/runtime-fixture.js';

// Run from example/software-factory after building the runtime at the repository root.

// Real package installation + subprocess boundaries; no GitHub or model calls.
test('installed Factory CLI and optional builder share canonical identities and reject executable authoring', () => {
  const root = mkdtempSync(join(tmpdir(), 'factory-package-'));
  const owner = randomUUID();
  const marker = join(root, '.owner');
  writeFileSync(marker, owner, { flag: 'wx' });
  try {
    const cwd = installPackages(root);
    const runtime = join(cwd, 'node_modules/@intelligent-iterations/ii-agent-runtime');
    assertRuntimePackageBoundary(cwd, runtime);
    assertPublicEntryPoints(cwd, runtime);
    const run = factoryCli(cwd);
    assertSampleValid(cwd, run);
    assertCanonicalArtifactIdentity(cwd, run);
    assertInvalidAuthoringRefused(cwd, run);
  } finally {
    assert.equal(readFileSync(marker, 'utf8'), owner);
    rmSync(root, { recursive: true });
  }
});

function installPackages(root: string): string {
  const repo = resolve(import.meta.dirname, '../../..');
  const pack = (cwd: string) => JSON.parse(execFileSync('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', root], { cwd, encoding: 'utf8' }))[0].filename as string;
  const runtime = process.env.II_RUNTIME_PACKAGE_TARBALL ?? execFileSync(process.execPath,
    [join(repo, 'scripts', 'pack-runtime.mjs'), root], { encoding: 'utf8', timeout: 120000 }).trim();
  const factory = pack(join(repo, 'example/software-factory'));
  const cwd = join(root, 'consumer'); mkdirSync(cwd);
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
  // npm ci does not populate all registry metadata needed to install the packed
  // packages. Allow a cold runner to fetch it instead of requiring a warm cache.
  execFileSync('npm', ['install', '--prefer-offline', '--ignore-scripts', '--no-audit', '--no-fund', runtime, join(root, factory)], { cwd, stdio: 'pipe' });
  return cwd;
}

function assertRuntimePackageBoundary(cwd: string, installedRuntime: string): void {
  for (const removed of ['github', 'pipeline/run.js', 'pipeline/create-pipeline.js', 'providers/source/github/issue.js', 'providers/source/github/pipeline.js', 'providers/source/github/checkout.js', 'providers/source/github/secrets.js', 'providers/harness/codex/worker.js', 'providers/harness/codex/adapter.js', 'pipeline/setup-plan.js', 'runtime/authorization.js']) {
    assert.equal(existsSync(join(installedRuntime, 'dist', removed)), false, removed);
  }
  for (const directory of ['dist', 'modules', 'schemas']) inspectRuntime(join(installedRuntime, directory));
  const exported = execFileSync(process.execPath, ['--input-type=module', '-e',
    "import * as runtime from '@intelligent-iterations/ii-agent-runtime'; console.log(JSON.stringify(Object.keys(runtime)))"], { cwd, encoding: 'utf8' });
  const names = JSON.parse(exported) as string[];
  assert.ok(names.includes('createExecutionTarget'));
  for (const removed of ['createPipeline', 'runPipeline', 'githubIssueIntake', 'codexHarness', 'planSetup', 'authorizeInvocation']) assert.ok(!names.includes(removed));
}

// The application owns this regression check; runtime has no knowledge of its consumers.
function inspectRuntime(directory: string): void {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) inspectRuntime(path);
    else if (/\.(js|ts|tf|json|md)$/.test(entry.name)) {
      assert.doesNotMatch(entry.name, /\.test\.(?:js|d\.ts)$/, path);
      const source = readFileSync(path, 'utf8');
      assert.doesNotMatch(source, /factory/i, path);
      assert.doesNotMatch(source.replace(/[Gg]it[Hh]ub/g, ''), /\bhubs?\b|\bhub[A-Z_-]|[a-z]Hub(?!ub)/, path);
      assert.doesNotMatch(source, /\b(?:createPipeline|runPipeline|githubIssueIntake|authorizeIssueTask|githubOrderedAdmissionStore|issueInput|issueTask|openPullRequest|openChangeRequest|verifyPush|branchPrefix|ActionsIdentity|IssueTriggerOptions|PipelineTask|cloneRepository|executeCodexWorker|codexHarness|authorizeInvocation|InvocationEvidence|uploadGitHubSecret|verifyGitHubSecret|planSetup|launchPolicy|createGitHubApi|createInstallationIssuer|appJwt)\b/, path);
    }
  }
}


function assertPublicEntryPoints(cwd: string, installedRuntime: string): void {
  const packageManifest = JSON.parse(readFileSync(join(installedRuntime, 'package.json'), 'utf8'));
  const entryPoints = Object.keys(packageManifest.exports).map(path => path === '.'
    ? packageManifest.name : packageManifest.name + path.slice(1));
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    const [entries, packageName] = process.argv.slice(1);
    for (const name of JSON.parse(entries)) await import(name, name.endsWith('.json') ? { with: { type: 'json' } } : undefined);
    await assert.rejects(import(packageName + '/github'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
    const tools = await import(packageName + '/tools');
    assert.equal(typeof tools.githubContents, 'function');
    assert.equal(typeof tools.githubPermissionPreflight, 'function');
    assert.equal(typeof tools.openWorkerGateway, 'function');
  `, JSON.stringify(entryPoints), packageManifest.name], { cwd });
  assert.ok(entryPoints.includes(packageManifest.name + '/schemas/invocation-catalog.json'));
  const usage = spawnSync(join(cwd, 'node_modules/.bin/ii-agent-runtime'), ['compile', '--format', 'json', '--unknown'],
    { cwd, encoding: 'utf8', timeout: 10000, env: { PATH: process.env.PATH } });
  assert.equal(usage.status, 2);
  assert.equal(usage.stdout, '');
  assert.equal(JSON.parse(usage.stderr).error.code, 'INVALID_ARGUMENTS');
}

function factoryCli(cwd: string) {
  const cli = join(cwd, 'node_modules/.bin/software-factory');
  return (args: string[]) => spawnSync(cli, args, { cwd, encoding: 'utf8', timeout: 10000, env: { PATH: process.env.PATH } });
}

type RunFactoryCli = ReturnType<typeof factoryCli>;
function assertSampleValid(cwd: string, run: RunFactoryCli): void {
  const sample = join(cwd, 'node_modules/@intelligent-iterations/software-factory-example/config.example.json');
  const sampleValidation = run(['validate', sample]);
  assert.equal(sampleValidation.status, 0, sampleValidation.stderr);
  assert.match(JSON.parse(sampleValidation.stdout).artifactDigest, /^sha256:[a-f0-9]{64}$/);
}

function assertCanonicalArtifactIdentity(cwd: string, run: RunFactoryCli): void {
  const factoryConfiguration = fixture();
  const { source: _source, ...runtimeConfiguration } = factoryConfiguration;
  writeFileSync(join(cwd, 'runtime.json'), JSON.stringify(factoryConfiguration, null, 2));
  writeFileSync(join(cwd, 'infrastructure.json'), JSON.stringify(runtimeConfiguration, null, 2));
  const validated = run(['validate', 'runtime.json']);
  assert.equal(validated.status, 0, validated.stderr);
  const identities = JSON.parse(validated.stdout);
  mkdirSync(join(cwd, 'artifacts'));
  const compiled = run(['compile', 'runtime.json', '--output-directory', 'artifacts']);
  assert.equal(compiled.status, 0, compiled.stderr);
  const artifact = JSON.parse(compiled.stdout);
  assert.equal(artifact.artifactDigest, identities.artifactDigest);
  writeFileSync(join(cwd, 'builder.mjs'), `import {defineRuntime,canonicalJson} from '@intelligent-iterations/ii-agent-runtime/runtime';
import {readFileSync} from 'node:fs';
process.stdout.write(canonicalJson(defineRuntime(JSON.parse(readFileSync('infrastructure.json','utf8')))));`);
  const built = execFileSync(process.execPath, ['builder.mjs'], { cwd, encoding: 'utf8' });
  const canonicalArtifact = readFileSync(resolve(cwd, artifact.directory, 'canonical.json'), 'utf8');
  assert.equal(canonicalArtifact, built);
  assert.deepEqual(JSON.parse(canonicalArtifact), runtimeConfiguration);
  assert.equal(`sha256:${createHash('sha256').update(built).digest('hex')}`, identities.artifactDigest);
}

function assertInvalidAuthoringRefused(cwd: string, run: RunFactoryCli): void {
  const invalid = fixture();
  invalid.limits.timeoutMinutes = -1;
  writeFileSync(join(cwd, 'runtime.json'), JSON.stringify(invalid));
  const rejected = run(['validate', 'runtime.json']);
  assert.equal(rejected.status, 1); assert.match(rejected.stderr, /SCHEMA/); assert.equal(rejected.stdout, '');
  writeFileSync(join(cwd, 'executable.ts'), 'throw new Error("EXECUTED_CUSTOMER_CODE");');
  const executable = run(['validate', 'executable.ts']);
  assert.equal(executable.status, 1); assert.match(executable.stderr, /FILE_FORMAT/); assert.doesNotMatch(executable.stderr, /EXECUTED_CUSTOMER_CODE/);
  const launch = run(['hub-launch']);
  assert.equal(launch.status, 1); assert.match(launch.stderr, /hub workflow on a GitHub-hosted runner/);
}
