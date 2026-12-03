import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { starterSummary, STARTER_HARNESSES } from './create-starter.js';
import { painter, terminalColor } from './terminal-style.js';

const cliFile = fileURLToPath(new URL('../deployment/cli.ts', import.meta.url));
const tsxLoader = import.meta.resolve('tsx');
const ESC = String.fromCharCode(27);
const stripStyle = (text: string) => text.replace(/\u001b\[[0-9;]*m/g, '');

let workingDirectory: string;
before(() => { workingDirectory = mkdtempSync(join(tmpdir(), 'ii-init-style-')); });
after(() => rmSync(workingDirectory, { recursive: true, force: true }));

/** Runs `init` with stdout piped (never a terminal) and exactly the colour variables given. */
function init(directory: string, environment: Record<string, string>, ...args: string[]) {
  const { FORCE_COLOR: _force, NO_COLOR: _none, TERM: _term, ...inherited } = process.env;
  return spawnSync(process.execPath, ['--import', tsxLoader, cliFile, 'init', directory, ...args],
    { cwd: workingDirectory, encoding: 'utf8', env: { ...inherited, ...environment } });
}

test('styling is on for a terminal, FORCE_COLOR forces it on, and NO_COLOR beats both', () => {
  const terminal = { isTTY: true };
  const pipe = { isTTY: false };
  assert.equal(terminalColor({}, terminal), true);
  assert.equal(terminalColor({}, pipe), false);
  assert.equal(terminalColor({ TERM: 'dumb' }, terminal), false);
  assert.equal(terminalColor({ FORCE_COLOR: '1' }, pipe), true);
  assert.equal(terminalColor({ FORCE_COLOR: 'true' }, pipe), true);
  assert.equal(terminalColor({ FORCE_COLOR: '0' }, terminal), false); // a terminal, but turned off
  assert.equal(terminalColor({ FORCE_COLOR: 'false' }, pipe), false);
  assert.equal(terminalColor({ NO_COLOR: '1' }, terminal), false);
  assert.equal(terminalColor({ NO_COLOR: '1', FORCE_COLOR: '1' }, terminal), false);
  assert.equal(terminalColor({ NO_COLOR: '', FORCE_COLOR: '1' }, pipe), true);
});

test('the painter wraps text in basic codes with a full reset, or leaves it alone', () => {
  assert.equal(painter(true).bold('x'), `${ESC}[1mx${ESC}[0m`);
  assert.equal(painter(true).dim('x'), `${ESC}[2mx${ESC}[0m`);
  assert.equal(painter(true).cyan('x'), `${ESC}[36mx${ESC}[0m`);
  assert.equal(painter(false).cyan('x'), 'x');
});

test('the styled summary is the plain summary with codes added', () => {
  for (const harness of STARTER_HARNESSES) {
    const plain = starterSummary('my-agent', harness);
    const styled = starterSummary('my-agent', harness, painter(true));
    assert.notEqual(styled, plain);
    assert.equal(stripStyle(styled), plain);
    assert.ok(styled.includes(`Created ${ESC}[1mmy-agent/${ESC}[0m`));
    assert.ok(styled.includes(`  ${ESC}[1mrun.mjs${ESC}[0m`));
    assert.ok(styled.includes(`${ESC}[2mstarts the run${ESC}[0m`));
    assert.ok(styled.includes(`${ESC}[2mRun it:${ESC}[0m  ${ESC}[36mnode my-agent/run.mjs${ESC}[0m`) || styled.includes(`${ESC}[2mRun it:${ESC}[0m        ${ESC}[36mnode my-agent/run.mjs${ESC}[0m`));
  }
  assert.ok(starterSummary('k', 'codex', painter(true)).includes(`${ESC}[36mread -rs OPENAI_API_KEY && export OPENAI_API_KEY${ESC}[0m`));
});

test('init prints styled text only when styling is forced, and plain text with NO_COLOR, TERM=dumb or a pipe', () => {
  const plain = init('plain-pipe', {});
  assert.equal(plain.status, 0, plain.stderr);
  assert.ok(!plain.stdout.includes(ESC));
  assert.equal(plain.stdout, `${starterSummary('plain-pipe')}\n`);

  const forced = init('forced', { FORCE_COLOR: '1' });
  assert.ok(forced.stdout.includes(`${ESC}[36mnode forced/run.mjs${ESC}[0m`));
  assert.equal(stripStyle(forced.stdout), `${starterSummary('forced')}\n`);

  const cases: Array<[string, Record<string, string>]> = [
    ['no-color', { NO_COLOR: '1' }], ['no-color-wins', { NO_COLOR: '1', FORCE_COLOR: '1' }], ['dumb', { TERM: 'dumb' }],
  ];
  for (const [directory, environment] of cases) {
    const result = init(directory, environment);
    assert.equal(result.stdout, `${starterSummary(directory)}\n`, directory);
  }
  const codex = init('codex-forced', { FORCE_COLOR: '1' }, '--harness', 'codex');
  assert.equal(stripStyle(codex.stdout), `${starterSummary('codex-forced', 'codex')}\n`);
});
