import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// The starter in templates/ is a plain JavaScript copy of example/quickstart. These tests fail when the two drift.
const root = fileURLToPath(new URL('../../', import.meta.url));
const read = (path: string) => readFileSync(`${root}${path}`, 'utf8');
const template = (path: string) => read(`templates/quickstart/${path}`);
const example = (path: string) => read(`example/quickstart/${path}`);

/** Text passed to console.log, console.error and report(), which is what a person sees printed, in any order. */
function printedWording(source: string): string[] {
  return [...source.matchAll(/(?:console\.(?:log|error)|report)\(\s*(['`])((?:\\.|(?!\1).)*)\1/g)].map(match => match[2]!).sort();
}

/** Every quoted string except import paths, so a changed message or pattern is noticed. */
function messages(source: string): string[] {
  return [...source.replace(/^import .*$/gm, '').matchAll(/(['`])((?:\\.|(?!\1).)*)\1/g)].map(match => match[2]!).sort();
}

/** One setting such as `memoryMiB: 512`, read from either the TypeScript or the JavaScript runtime file. */
function setting(source: string, key: string): string {
  const match = source.match(new RegExp(`\\b${key}: (\\[[^\\]]*\\]|'[^']*'|[0-9_]+|true|false)`));
  assert.ok(match, `${key} is missing`);
  return match[1]!;
}

test('the starter prints what example/quickstart prints', () => {
  assert.deepEqual(printedWording(template('run.mjs')), printedWording(example('src/cli.ts')));
  assert.deepEqual(printedWording(template('support/worker-run.mjs')), printedWording(example('src/worker-run.ts')));
});

test('the starter runtime has the settings of example/quickstart', () => {
  for (const key of ['name', 'history', 'image', 'cpu', 'memoryMiB', 'timeoutSeconds', 'command', 'args', 'networkProbe', 'grantedPaths']) {
    assert.equal(setting(template('runtime.mjs'), key), setting(example('src/runtime.ts'), key), key);
  }
});

test('the starter image digest is the one in the Linux host Dockerfile and in the example', () => {
  const digest = setting(template('runtime.mjs'), 'image');
  assert.match(digest, /@sha256:[a-f0-9]{64}'$/);
  const fromLines = (dockerfile: string) => dockerfile.split('\n').filter(line => line.startsWith('FROM '));
  assert.deepEqual(fromLines(template('linux-host/Dockerfile')), fromLines(example('linux-host/Dockerfile')));
});

test('the starter host files, tool and gateway match example/quickstart', () => {
  for (const file of ['welcome.txt', 'private-notes.txt']) assert.equal(template(`host-files/${file}`), example(`host-files/${file}`));
  assert.deepEqual(messages(template('read-host-file-tool.mjs')), messages(example('src/read-host-file-tool.ts')));
  assert.deepEqual(messages(template('support/tool-gateway.mjs')), messages(example('src/tool-gateway.ts')));
});

test('the starter agent is the example agent apart from the file it names in a comment', () => {
  const normalized = (source: string) => source.replace(/src\/runtime\.ts|runtime\.mjs/, 'runtime file');
  assert.equal(normalized(template('agent.mjs')), normalized(example('worker/agent.mjs')));
});

test('the macOS launcher gives each run its own temporary directory, so a run right after another finds it mounted', () => {
  for (const launcher of [template('support/linux-host.mjs'), readFileSync(new URL('../../templates/codex/support/linux-host.mjs', import.meta.url), 'utf8')])
    assert.match(launcher, /const temporaryDirectory = mkdtempSync\(/);
});
