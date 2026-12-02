// npm run test:package: the path a newcomer takes when they copy this folder next to their own project.
// It packs the runtime this example depends on, copies the example outside the repository, installs the
// runtime from that tarball, and runs the checks, build, CLI and compiled demo test in the copy. Nothing in it calls
// OpenAI: the copy runs without OPENAI_API_KEY, and the demo test intercepts the model calls.
import { cpSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const runtimeName = '@intelligent-iterations/ii-agent-runtime';
const example = fileURLToPath(new URL('../', import.meta.url));
// If npm needs Git, it never reads the system Git config or asks a credential helper (no keychain prompts).
const environment = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: '' };
delete environment.OPENAI_API_KEY;
const run = (command, args, cwd) => execFileSync(command, args, { cwd, env: environment, stdio: 'inherit', timeout: 600000 });
// Build output, installed packages and local settings stay behind, as in a fresh copy.
const local = new Set(['node_modules', 'dist', 'config.json', '.env']);
const copied = path => { const parts = relative(example, path).split(sep); return !local.has(parts[0]) && !parts.includes('node_modules'); };

// Inside this repository the dependency is file:../.. (the checkout itself); in your own copy it is the GitHub repository.
const spec = JSON.parse(readFileSync(join(example, 'package.json'), 'utf8')).dependencies[runtimeName];
const runtime = spec.startsWith('file:') ? resolve(example, spec.slice('file:'.length)) : undefined;
if (runtime && !existsSync(join(runtime, 'node_modules'))) {
  console.error(`Run npm ci in ${runtime} first: it installs and builds the runtime this example uses.`);
  process.exit(1);
}
const temp = mkdtempSync(join(tmpdir(), 'subagent-handoff-standalone-'));
try {
  const destination = join(temp, 'subagent-handoff');
  cpSync(example, destination, { recursive: true, filter: copied });
  for (const entry of readdirSync(join(destination, 'src'), { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.ts') || entry.name.endsWith('.test.ts')) continue;
    const source = readFileSync(join(entry.parentPath, entry.name), 'utf8');
    assert.ok(!/from ['"](?:\.\.\/){2}|ii-agent-runtime\/src/.test(source), 'example must consume installed exports only');
    assert.ok(!/scripted/i.test(source), `${entry.name}: test doubles belong only in tests`);
  }
  if (runtime) {
    const tarball = process.env.II_RUNTIME_PACKAGE_TARBALL ?? execFileSync(process.execPath,
      [join(runtime, 'scripts', 'pack-runtime.mjs'), temp], { env: environment, encoding: 'utf8', timeout: 120000 }).trim();
    run('npm', ['install', '--no-audit', '--no-fund', tarball], destination);
  } else run('npm', ['ci', '--no-audit', '--no-fund'], destination);
  assert.ok(!lstatSync(join(destination, 'node_modules', runtimeName)).isSymbolicLink(), 'the copy must use an installed runtime, not a link');
  for (const args of [['run', 'check'], ['run', 'build']]) run('npm', args, destination);
  const output = args => execFileSync('node', args, { cwd: destination, env: environment, encoding: 'utf8', timeout: 120000 });
  assert.match(output(['dist/src/cli.js', '--help']), /npm run demo/);
  // The analysis needs no key: the bundled sample through config.example.json, as a newcomer runs it first.
  assert.match(output(['dist/src/cli.js', '--config', 'config.example.json', '--analyze']),
    /Reachable through the coder: write-file on 2 file\(s\) \[src\/cart\.js, src\/currency\.js\]/);
  // The compiled demo function with its OpenAI calls intercepted, and the compiled CLI's missing-key message.
  run('node', ['--test', 'dist/test/demo.test.js'], destination);
  console.log('Copied example with the packed runtime: install, checks (with test:demo), build, compiled CLI help and analysis, and the compiled demo test passed.');
} finally { rmSync(temp, { recursive: true, force: true }); }
