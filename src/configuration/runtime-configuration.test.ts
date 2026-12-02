import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stringify } from 'yaml';
import { canonicalJson, compileConfiguration, compileConfigurationText, defineRuntime, ConfigurationError } from './runtime-configuration.js';
import { fixture } from '../../test/runtime-fixture.js';

test('runtime configuration requires an explicit deployment target', () => {
  const configuration = fixture();
  const { hosting, ...environment } = configuration.environment;
  assert.throws(() => compileConfiguration({ ...configuration, environment }), ConfigurationError);
  for (const invalid of [null, {}, { provider: 'unknown' }]) {
    assert.throws(() => compileConfiguration({ ...configuration, environment: { ...environment, hosting: invalid } }), ConfigurationError);
  }
  assert.deepEqual(compileConfiguration(configuration).configuration.environment.hosting, hosting);
});

test('removed native execution providers are rejected by configuration', () => {
  const executorImage = 'example/executor@sha256:' + 'a'.repeat(64);
  for (const hosting of [
    { provider: 'vercel', executorImage, projectId: 'project', teamId: 'team' },
    { provider: 'railway', executorImage, environmentId: 'environment' },
    { provider: 'fly', executorImage, app: 'example-app', region: 'yyz' },
  ]) {
    const configuration = fixture();
    assert.throws(() => compileConfiguration({ ...configuration, environment: { ...configuration.environment, hosting } }), ConfigurationError);
  }
});

test('RFC 8785 number, Unicode, escaping and UTF-16 key-order conformance vector', () => {
  const input = { '\u20ac': 'Euro', '\r': 'CR', '\ufb33': 'Hebrew', '1': 'one', '\ud83d\ude00': 'emoji', '\u0080': 'control', '\u00f6': 'o' };
  assert.equal(canonicalJson(input), '{"\\r":"CR","1":"one","\u0080":"control","ö":"o","€":"Euro","😀":"emoji","דּ":"Hebrew"}');
  assert.equal(canonicalJson([333333333.33333329, 1e30, 4.50, 2e-3, 1e-27, -0]), '[333333333.3333333,1e+30,4.5,0.002,1e-27,0]');
});

test('generated authoring variants agree; semantic changes affect identity, revisions only affect artifact identity', () => {
  let seed = 0x51;
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
  for (let index = 0; index < 100; index++) {
    const input = fixture();
    input.id = `generated-${index}`;
    input.instructions = `Fix issue ${Math.floor(random() * 100000)}. Preserve Unicode: é 😀`;
    const expected = compileConfiguration(input);
    const reversed = Object.fromEntries(Object.entries(input).reverse());
    assert.deepEqual(compileConfigurationText(JSON.stringify(reversed), 'json'), expected, `seed 0x51 case ${index}`);
    assert.deepEqual(compileConfigurationText(stringify(reversed), 'yaml'), expected);
    assert.deepEqual(compileConfiguration(defineRuntime(input)), expected);
    input.revision = 'another-revision';
    assert.equal(compileConfiguration(input).setupDigest, expected.setupDigest);
    assert.notEqual(compileConfiguration(input).artifactDigest, expected.artifactDigest);
    input.instructions += ' Changed requirement.';
    assert.notEqual(compileConfiguration(input).setupDigest, expected.setupDigest);
  }
});

test('reject executable, lossy, cyclic, oversized or non-Unicode inputs without invoking user code', () => {
  let called = 0;
  const cycle: Record<string, unknown> = {}; cycle.self = cycle;
  const evil = Object.defineProperty({}, 'key', { enumerable: true, get: () => { called++; return 'secret'; } });
  for (const input of [evil, new Proxy({}, { ownKeys: () => { called++; return []; } }), cycle,
    { toJSON: () => { called++; } }, [undefined], new Array(3), NaN, Infinity, new Date(), '\ud800', { ['\udfff']: 1 }, 'x'.repeat(1048577)]) {
    assert.throws(() => canonicalJson(input), ConfigurationError);
  }
  assert.equal(called, 0);
});

test('ambiguous syntax, duplicate JSON keys, YAML tags and coercions cannot change validated meaning', () => {
  for (const input of ['id: a\nid: b', 'id: &ref a\nrevision: *ref', 'id: !!str a', 'id: {<<: {x: 1}}',
    'id: 0x12', 'id: .inf', 'id: 01', 'id: True', 'id:\n', 'id: a\n---\nid: b']) {
    assert.throws(() => compileConfigurationText(input, 'yaml'), ConfigurationError);
  }
  const json = JSON.stringify(fixture()).replace('"schemaVersion":2', '"schemaVersion":2,"schemaVersion":2');
  assert.throws(() => compileConfigurationText(json, 'json'), ConfigurationError);
});

test('runtime configuration rejects caller-owned settings, raw secrets and invalid budgets', () => {
  const cases: unknown[] = [
    { ...fixture(), privateKey: 'sentinel-secret-that-must-not-appear' },
    { ...fixture(), source: { provider: 'github', repository: 'example/project', appId: 100, installationId: 200, additionalRepositories: [] } },
  ];
  const badBudget = fixture(); badBudget.limits.maxCostMicrousdPerMonth = 1; cases.push(badBudget);
  const unknownField = { ...fixture(), harness: { ...fixture().harness, apiKey: 'sentinel-secret-that-must-not-appear' } }; cases.push(unknownField);
  for (const input of cases) {
    assert.throws(() => compileConfiguration(input), error => error instanceof ConfigurationError && !error.message.includes('sentinel'));
  }
});

test('all declared meaningful leaf values are validated or change the setup digest', () => {
  const original = fixture();
  const base = compileConfiguration(original).setupDigest;
  function paths(value: unknown, prefix: string[] = []): string[][] {
    if (typeof value !== 'object' || value === null) return [prefix];
    return Object.entries(value).flatMap(([key, item]) => paths(item, [...prefix, key]));
  }
  for (const path of paths(original).filter(path => path[0] !== 'revision')) {
    assertLeafChangesDigest(original, path, base);
  }
});

function assertLeafChangesDigest(original: ReturnType<typeof fixture>, path: string[], base: string): void {
  const changed = structuredClone(original) as unknown as Record<string, any>;
  let parentObject = changed;
  for (const part of path.slice(0, -1)) parentObject = parentObject[part];
  const key = path.at(-1)!;
  const value = parentObject[key];
  parentObject[key] = typeof value === 'number' ? value + 1 : typeof value === 'boolean' ? !value : value + '-change';
  try { assert.notEqual(compileConfiguration(changed).setupDigest, base, path.join('.')); }
  catch (error) { if (!(error instanceof ConfigurationError)) throw error; }
}

test('schema diagnostics identify the authored value without exposing its contents', () => {
  const input = fixture();
  input.limits.timeoutMinutes = 'SENTINEL_PRIVATE_VALUE' as unknown as number;
  for (const format of ['json', 'yaml'] as const) {
    const source = format === 'json' ? JSON.stringify(input, null, 2) : stringify(input);
    const offset = source.indexOf(format === 'json' ? '"SENTINEL_PRIVATE_VALUE"' : 'SENTINEL_PRIVATE_VALUE');
    const prefix = source.slice(0, offset).split('\n');
    assert.throws(() => compileConfigurationText(source, format), error => {
      assert.ok(error instanceof ConfigurationError);
      assert.equal(error.code, 'SCHEMA');
      assert.equal(error.pointer, '/limits/timeoutMinutes');
      assert.deepEqual(error.location, { line: prefix.length, column: prefix.at(-1)!.length + 1 });
      assert.doesNotMatch(error.message, /SENTINEL/);
      return true;
    });
  }
});

test('missing configuration fields name the repair and keep the source location', () => {
  const configuration = fixture();
  const { timeoutMinutes: _timeoutMinutes, ...limits } = configuration.limits;
  const input = { ...configuration, limits };
  assert.throws(() => compileConfigurationText(JSON.stringify(input, null, 2), 'json'), error => {
    assert.ok(error instanceof ConfigurationError);
    assert.equal(error.code, 'SCHEMA');
    assert.equal(error.pointer, '/limits');
    assert.ok(error.location?.line);
    assert.match(error.message, /Add the required field "timeoutMinutes"/);
    return true;
  });
});
