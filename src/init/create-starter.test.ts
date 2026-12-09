import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cliFile = fileURLToPath(new URL('../deployment/cli.ts', import.meta.url));
const tsxLoader = import.meta.resolve('tsx');
const starterFiles = ['agent.mjs', 'host-files/private-notes.txt', 'host-files/welcome.txt', 'linux-host/Dockerfile',
  'read-host-file-tool.mjs', 'run.mjs', 'runtime.mjs', 'support/linux-host.mjs', 'support/terminal-style.mjs', 'support/tool-gateway.mjs', 'support/worker-run.mjs'];

let workingDirectory: string;
before(() => { workingDirectory = mkdtempSync(join(tmpdir(), 'ii-init-')); });
after(() => rmSync(workingDirectory, { recursive: true, force: true }));

// The test runner may set FORCE_COLOR for its child processes; these tests read the plain output.
const { FORCE_COLOR: _forcedColor, ...plainEnvironment } = process.env;
const init = (...args: string[]) => spawnSync(process.execPath, ['--import', tsxLoader, cliFile, 'init', ...args],
  { cwd: workingDirectory, encoding: 'utf8', env: plainEnvironment });
const filesUnder = (directory: string) => readdirSync(directory, { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name).slice(directory.length + 1)).sort();

test('init writes the starter into agent-runtime and prints what it wrote', () => {
  const result = init();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(filesUnder(join(workingDirectory, 'agent-runtime')), starterFiles);
  assert.equal(result.stdout, `Created agent-runtime/

  runtime.mjs               the worker, its limits, the agent, and the grant
  read-host-file-tool.mjs   the tool the agent may call
  agent.mjs                 a scripted stand-in for your agent
  host-files/               two files on the host; the grant covers one
  run.mjs                   starts the run
  linux-host/               the Linux container macOS needs for Docker workers
  support/                  gateway and launch code; no need to edit

Run it:  node agent-runtime/run.mjs
`);
});

test('init refuses a non-empty directory and writes nothing', () => {
  const result = init();
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, 'agent-runtime/ already exists and is not empty. Nothing was written. Choose another directory: ii-agent-runtime init <directory>\n');
  assert.deepEqual(filesUnder(join(workingDirectory, 'agent-runtime')), starterFiles);
});

test('init leaves existing files alone when the directory holds other work', () => {
  const existing = join(workingDirectory, 'mine');
  mkdirSync(existing);
  writeFileSync(join(existing, 'notes.txt'), 'keep me');
  const result = init('mine');
  assert.equal(result.status, 1);
  assert.deepEqual(readdirSync(existing), ['notes.txt']);
  assert.equal(readFileSync(join(existing, 'notes.txt'), 'utf8'), 'keep me');
});

test('init accepts a custom directory name, including an existing empty directory', () => {
  mkdirSync(join(workingDirectory, 'empty-one'));
  for (const name of ['other-name', 'empty-one']) {
    const result = init(name);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.startsWith(`Created ${name}/\n`));
    assert.ok(result.stdout.endsWith(`Run it:  node ${name}/run.mjs\n`));
    assert.deepEqual(filesUnder(join(workingDirectory, name)), starterFiles);
  }
});

test('init rejects an extra argument and a path that is a file', () => {
  assert.equal(init('a', 'b').status, 2);
  writeFileSync(join(workingDirectory, 'a-file'), '');
  const result = init('a-file');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^a-file already exists and is not a directory\. Nothing was written\./);
  assert.ok(existsSync(join(workingDirectory, 'a-file')));
});

const codexStarterFiles = ['host-files/private-notes.txt', 'host-files/welcome.txt', 'linux-host/Dockerfile', 'read-host-file-tool.mjs',
  'run.mjs', 'runtime.mjs', 'support/linux-host.mjs', 'support/starter-telemetry.mjs', 'support/terminal-style.mjs',
  'support/tool-gateway.mjs', 'support/worker-run.mjs', 'telemetry.mjs',
  'worker/activity.mjs', 'worker/agent.mjs', 'worker/mcp.mjs', 'worker/package-lock.json', 'worker/package.json', 'worker/thread-activity.mjs'];

test('init --harness codex writes the Codex starter and prints what it wrote and how to run it', () => {
  const result = init('--harness', 'codex', 'with-codex');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(filesUnder(join(workingDirectory, 'with-codex')), codexStarterFiles);
  assert.equal(result.stdout, `Created with-codex/

  runtime.mjs               the worker, Codex, the task, grant, and budget
  telemetry.mjs             shows recorded runs and exports OpenTelemetry data
  read-host-file-tool.mjs   the tool the agent may call
  worker/                   what runs in the worker: Codex and the tool bridge
  host-files/               two files on the host; the grant covers one
  run.mjs                   starts the run
  linux-host/               the Linux container macOS needs for Docker workers
  support/                  gateway and launch code; no need to edit

Set your key:  read -rs OPENAI_API_KEY && export OPENAI_API_KEY
Run it:        node with-codex/run.mjs
`);
});

test('init --harness stand-in is the plain init, and the flag may come before or after the directory', () => {
  for (const args of [['--harness', 'stand-in', 'named-stand-in'], ['named-after', '--harness', 'stand-in']]) {
    const result = init(...args);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(filesUnder(join(workingDirectory, args.find(arg => arg.startsWith('named'))!)), starterFiles);
  }
});

test('init rejects an unknown harness with the usage error and writes nothing', () => {
  const result = init('--harness', 'claude', 'never-written');
  assert.equal(result.status, 2);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, 'Error: --harness must be stand-in or codex\nRun ii-agent-runtime --help for usage.\n');
  assert.equal(existsSync(join(workingDirectory, 'never-written')), false);
  assert.equal(spawnSync(process.execPath, ['--import', tsxLoader, cliFile, 'compile', '--harness', 'codex'], { encoding: 'utf8' }).status, 2);
});

test('the Codex starter refuses to run without OPENAI_API_KEY, before Docker or anything else starts', () => {
  const bin = join(workingDirectory, 'fake-bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'docker'), `#!/bin/sh\necho started > ${join(workingDirectory, 'docker-was-started')}\n`, { mode: 0o755 });
  for (const key of [undefined, '']) {
    const environment: Record<string, string> = { PATH: bin };
    if (key !== undefined) environment.OPENAI_API_KEY = key;
    const result = spawnSync(process.execPath, [join(workingDirectory, 'with-codex', 'run.mjs')], { encoding: 'utf8', env: environment });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, 'Set OPENAI_API_KEY to run this starter. The key stays at the gateway and is never given to the agent.\n');
  }
  assert.equal(existsSync(join(workingDirectory, 'docker-was-started')), false);
});
