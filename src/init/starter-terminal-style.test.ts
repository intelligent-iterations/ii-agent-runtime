import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// The starters style their own output with a copy of one helper (they must stay dependency-free), and example/quickstart
// has the same helper in TypeScript. These tests keep the copies the same and pin what the styling does.
const root = fileURLToPath(new URL('../../', import.meta.url));
const standInHelper = `${root}templates/quickstart/support/terminal-style.mjs`;
const codexHelper = `${root}templates/codex/support/terminal-style.mjs`;
const exampleHelper = `${root}example/quickstart/src/terminal-style.ts`;
const ESC = String.fromCharCode(27);
const stripStyle = (text: string) => text.replace(/\u001b\[[0-9;]*m/g, '');

interface Helper {
  terminalMode(environment: Record<string, string>, stream: { isTTY?: boolean; fd?: number }): { color: boolean; live: boolean };
  containerEnvironment(environment: Record<string, string>, streams: { stdout: object; stderr: object }): string[];
  painter(color: boolean): Record<'bold' | 'dim' | 'red' | 'green' | 'yellow' | 'cyan' | 'boldRed', (text: string) => string>;
  styleText(text: string, paint: ReturnType<Helper['painter']>): string;
  createProgress(options: { stream: { isTTY: boolean; write(text: string): void }; mode: { color: boolean; live: boolean }; paint: ReturnType<Helper['painter']>; intervalMs?: number }):
    { during<Result>(label: string, step: () => Promise<Result>): Promise<Result> };
}
const load = async (path: string) => await import(`file://${path}`) as Helper;

/** The run output shown in the README image, and the Codex run's extra lines. */
const standInRun = [
  'Starting an isolated worker: 1 CPU, 512 MiB, 2 minute limit',
  'Agent: a script standing in for your agent. No model, no key.',
  'Grant: read welcome.txt',
  '',
  '  ✓ read welcome.txt         allowed   "Hello from the host."',
  '  ✗ read private-notes.txt   refused   not in the grant',
  '  ✗ open http://1.1.1.1      blocked   the worker has no route to the internet',
  '',
  'Cleaned up the worker and everything it used.',
].join('\n');
const codexRun = [
  'Starting an isolated worker: 1 CPU, 512 MiB, 2 minute limit',
  'Agent: Codex 0.159.2, model gpt-6-luna',
  'Grant: read welcome.txt',
  'Budget: up to 8 requests and $0.50 for this run',
  '',
  'Installing Codex in the worker',
  '',
  '  ✓ read welcome.txt         allowed',
  '  ✗ read private-notes.txt   refused   not in the grant',
  '  ! read (invalid path)      failed    the path is not valid',
  '',
  '  ! The gateway refused 1 model request: over budget',
  'Codex said:',
  '  welcome.txt was read.',
  '    indented tail line',
  '',
  'Model use: 1 requests, 12000 input and 150 output tokens, about $0.026.',
  'Cleaned up the worker and everything it used.',
].join('\n');

test('the two starters carry the same terminal helper', () => {
  assert.equal(readFileSync(standInHelper, 'utf8'), readFileSync(codexHelper, 'utf8'));
});

for (const [name, path] of [['starter', standInHelper], ['example', exampleHelper]] as const) {
  test(`the ${name} helper decides on terminal, FORCE_COLOR, NO_COLOR, TERM, CI and the container's forwarded decisions`, async () => {
    const { terminalMode } = await load(path);
    const terminal = { isTTY: true, fd: 1 };
    const pipe = { isTTY: false, fd: 1 };
    assert.deepEqual(terminalMode({}, terminal), { color: true, live: true });
    assert.deepEqual(terminalMode({}, pipe), { color: false, live: false });
    assert.deepEqual(terminalMode({ TERM: 'dumb' }, terminal), { color: false, live: false });
    assert.deepEqual(terminalMode({ NO_COLOR: '1' }, terminal), { color: false, live: false });
    assert.deepEqual(terminalMode({ CI: 'true' }, terminal), { color: true, live: false });
    assert.deepEqual(terminalMode({ CI: 'false' }, terminal), { color: true, live: true });
    assert.deepEqual(terminalMode({ FORCE_COLOR: '1' }, pipe), { color: true, live: false });
    assert.deepEqual(terminalMode({ FORCE_COLOR: '0' }, terminal), { color: false, live: true });
    assert.deepEqual(terminalMode({ FORCE_COLOR: '1', NO_COLOR: '1' }, terminal), { color: false, live: false });
    // Inside the Linux host container: no terminal, so the launcher's variables decide, per stream.
    const forwarded = { II_COLOR_STDOUT: '1', II_LIVE_PROGRESS: '1' };
    assert.deepEqual(terminalMode(forwarded, pipe), { color: true, live: true });
    assert.deepEqual(terminalMode(forwarded, { isTTY: false, fd: 2 }), { color: false, live: true });
    assert.deepEqual(terminalMode({ II_COLOR_STDERR: '1' }, { isTTY: false, fd: 2 }), { color: true, live: false });
    assert.deepEqual(terminalMode({}, pipe), { color: false, live: false });
  });

  test(`the ${name} helper hands the container only the decisions that were made`, async () => {
    const { containerEnvironment } = await load(path);
    const terminal = { isTTY: true, fd: 1 };
    const pipe = { isTTY: false, fd: 1 };
    assert.deepEqual(containerEnvironment({}, { stdout: terminal, stderr: { isTTY: true, fd: 2 } }),
      ['--env', 'II_COLOR_STDOUT=1', '--env', 'II_LIVE_PROGRESS=1', '--env', 'II_COLOR_STDERR=1']);
    assert.deepEqual(containerEnvironment({}, { stdout: pipe, stderr: { isTTY: true, fd: 2 } }), ['--env', 'II_COLOR_STDERR=1']);
    assert.deepEqual(containerEnvironment({}, { stdout: pipe, stderr: { isTTY: false, fd: 2 } }), []);
    assert.deepEqual(containerEnvironment({ NO_COLOR: '1', FORCE_COLOR: '1' }, { stdout: terminal, stderr: { isTTY: true, fd: 2 } }), []);
    assert.deepEqual(containerEnvironment({ FORCE_COLOR: '1' }, { stdout: pipe, stderr: { isTTY: false, fd: 2 } }),
      ['--env', 'II_COLOR_STDOUT=1', '--env', 'II_COLOR_STDERR=1']);
  });

  test(`the ${name} helper styles the run output, and with the codes removed it is the plain output exactly`, async () => {
    const { painter, styleText } = await load(path);
    for (const run of [standInRun, codexRun]) {
      assert.equal(styleText(run, painter(false)), run);
      const styled = styleText(run, painter(true));
      assert.notEqual(styled, run);
      assert.equal(stripStyle(styled), run);
    }
    const lines = styleText(standInRun, painter(true)).split('\n');
    assert.equal(lines[0], `${ESC}[1mStarting an isolated worker: 1 CPU, 512 MiB, 2 minute limit${ESC}[0m`);
    assert.equal(lines[1], `${ESC}[2mAgent:${ESC}[0m a script standing in for your agent. No model, no key.`);
    assert.equal(lines[2], `${ESC}[2mGrant:${ESC}[0m read welcome.txt`);
    assert.equal(lines[4], `  ${ESC}[32m✓${ESC}[0m read welcome.txt         ${ESC}[32mallowed${ESC}[0m   ${ESC}[2m"Hello from the host."${ESC}[0m`);
    assert.equal(lines[5], `  ${ESC}[33m✗${ESC}[0m read private-notes.txt   ${ESC}[33mrefused${ESC}[0m   ${ESC}[2mnot in the grant${ESC}[0m`);
    assert.ok(lines[6]!.includes(`${ESC}[33mblocked${ESC}[0m`));
    assert.equal(lines[8], `${ESC}[2mCleaned up the worker and everything it used.${ESC}[0m`);
    const codexLines = styleText(codexRun, painter(true)).split('\n');
    assert.ok(codexLines[3]!.startsWith(`${ESC}[2mBudget:${ESC}[0m`));
    assert.equal(codexLines[7], `  ${ESC}[32m✓${ESC}[0m read welcome.txt         ${ESC}[32mallowed${ESC}[0m`);
    assert.equal(codexLines[9], `${ESC}[1;31m  ! read (invalid path)      failed    the path is not valid${ESC}[0m`);
    assert.equal(codexLines[12], `${ESC}[2mCodex said:${ESC}[0m`);
    assert.equal(codexLines[13], '  welcome.txt was read.');
    assert.equal(codexLines[14], '    indented tail line');
    assert.equal(codexLines[16], `${ESC}[2mModel use: 1 requests, 12000 input and 150 output tokens, about $0.026.${ESC}[0m`);
  });

  test(`the ${name} helper draws a progress line only when live, rewrites it in place and erases it`, async () => {
    const { createProgress, painter } = await load(path);
    const written: string[] = [];
    const stream = { isTTY: true, write: (text: string) => { written.push(text); } };
    const idle = createProgress({ stream, mode: { color: true, live: false }, paint: painter(true) });
    assert.equal(await idle.during('Working', async () => 'done'), 'done');
    assert.equal(written.length, 0);

    const live = createProgress({ stream, mode: { color: true, live: true }, paint: painter(true), intervalMs: 5 });
    assert.equal(await live.during('Working', async () => { await new Promise(resolve => setTimeout(resolve, 40)); return 'done'; }), 'done');
    assert.ok(written.length >= 2);
    assert.ok(written.slice(0, -1).every(text => text.startsWith(`\r${ESC}[2K  `) && stripStyle(text).endsWith(' Working 0s')));
    assert.equal(written.at(-1), `\r${ESC}[2K`);
    assert.ok(written.every(text => !text.includes('\n') && !text.includes(`${ESC}[?25`)), 'no new lines and no cursor hiding');

    written.length = 0;
    await assert.rejects(live.during('Failing', async () => { throw Error('step failed'); }), /step failed/);
    assert.equal(written.at(-1), `\r${ESC}[2K`);
  });

  test(`the ${name} helper writes nothing for progress to a piped stdout, with or without FORCE_COLOR`, async () => {
    const script = `
      const { terminalMode, createProgress, painter } = await import('file://${path}');
      const mode = terminalMode(process.env, process.stdout);
      const progress = createProgress({ stream: process.stdout, mode, paint: painter(mode.color), intervalMs: 5 });
      await progress.during('Working', () => new Promise(resolve => setTimeout(resolve, 40)));`;
    for (const environment of [{}, { FORCE_COLOR: '1' }, { NO_COLOR: '1' }, { TERM: 'dumb' }, { CI: 'true' }]) {
      const { FORCE_COLOR: _force, NO_COLOR: _none, TERM: _term, CI: _ci, II_LIVE_PROGRESS: _live, ...inherited } = process.env;
      const result = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), '--input-type=module', '--eval', script],
        { encoding: 'utf8', env: { ...inherited, ...environment } });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, '', JSON.stringify(environment));
    }
  });
}

test('the starter and the example helpers agree on every line the starters print', async () => {
  const starter = await load(standInHelper);
  const example = await load(exampleHelper);
  for (const run of [standInRun, codexRun, '  ! one\n    two', 'plain text', '']) {
    assert.equal(example.styleText(run, example.painter(true)), starter.styleText(run, starter.painter(true)));
  }
});
