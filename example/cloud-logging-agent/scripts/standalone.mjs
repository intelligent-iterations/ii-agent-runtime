// npm run test:package: the path a newcomer takes when they copy this folder into their own repository.
// It packs the runtime this example depends on, copies the example outside the repository, installs the
// runtime from that tarball, and runs the checks, build, CLI and the demo test in the copy.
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
const run = (command, args, cwd) => execFileSync(command, args, { cwd, env: environment, stdio: 'inherit', timeout: 600000 });
// Build output, installed packages and local settings stay behind, as in a fresh copy.
const local = new Set(['node_modules', 'dist', 'config.json', '.env', '.state']);
const copied = path => { const parts = relative(example, path).split(sep); return !local.has(parts[0]) && !parts[0].startsWith('.linux-host-tmp') && !parts.includes('node_modules'); };

// Inside this repository the dependency is file:../.. (the checkout itself); in your own copy it is the GitHub repository.
const spec = JSON.parse(readFileSync(join(example, 'package.json'), 'utf8')).dependencies[runtimeName];
const runtime = spec.startsWith('file:') ? resolve(example, spec.slice('file:'.length)) : undefined;
if (runtime && !existsSync(join(runtime, 'node_modules'))) {
  console.error(`Run npm ci in ${runtime} first: it installs and builds the runtime this example uses.`);
  process.exit(1);
}
const temp = mkdtempSync(join(tmpdir(), 'cloud-logging-standalone-'));
try {
  const destination = join(temp, 'cloud-logging-agent');
  cpSync(example, destination, { recursive: true, filter: copied });
  for (const entry of readdirSync(join(destination, 'src'), { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.ts') || entry.name.endsWith('.test.ts')) continue;
    const source = readFileSync(join(entry.parentPath, entry.name), 'utf8');
    assert.ok(!/from ['"](?:\.\.\/){2}|ii-agent-runtime\/src/.test(source), 'example must consume installed exports only');
  }
  if (runtime) {
    const tarball = process.env.II_RUNTIME_PACKAGE_TARBALL ?? execFileSync(process.execPath,
      [join(runtime, 'scripts', 'pack-runtime.mjs'), temp], { env: environment, encoding: 'utf8', timeout: 120000 }).trim();
    run('npm', ['install', '--no-audit', '--no-fund', tarball], destination);
  } else run('npm', ['ci', '--no-audit', '--no-fund'], destination);
  assert.ok(!lstatSync(join(destination, 'node_modules', runtimeName)).isSymbolicLink(), 'the copy must use an installed runtime, not a link');
  for (const args of [['run', 'check'], ['run', 'build']]) run('npm', args, destination);
  run('node', ['dist/src/cli.js', '--help'], destination);
  // The demo's own code, from the copy, with its Google calls redirected to the upstream emulator (Docker only).
  const demo = execFileSync('npm', ['run', 'test:demo'], { cwd: destination, env: environment, encoding: 'utf8', timeout: 600000 });
  assert.match(demo, /7 ERROR-or-higher entries in 4 groups\./);
  console.log('Copied example with the packed runtime: install, checks, build, CLI help and the demo test passed.');
} finally { rmSync(temp, { recursive: true, force: true }); }
