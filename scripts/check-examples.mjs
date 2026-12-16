import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const examples = join(root, 'example');
const directories = readdirSync(examples, { withFileTypes: true })
  .filter(entry => entry.isDirectory() && existsSync(join(examples, entry.name, 'package.json')))
  .map(entry => entry.name).sort();
const mode = process.argv[2];
if (!['check', 'test:package'].includes(mode)) throw Error('Choose check or test:package.');

const scratch = mode === 'test:package' ? mkdtempSync(join(tmpdir(), 'ii-runtime-examples-')) : undefined;
try {
  // Checking the examples runs each quickstart for real; keep those runs out of the user's run history.
  const environment = { ...process.env, II_RUNTIME_HISTORY_DISABLED: '1' };
  if (scratch) {
    environment.II_RUNTIME_PACKAGE_TARBALL = execFileSync(process.execPath, [
      join(root, 'scripts', 'pack-runtime.mjs'), scratch,
    ], { encoding: 'utf8', timeout: 120000 }).trim();
  }
  for (const name of directories) {
    console.log(`\n${name} - ${mode}`);
    const cwd = join(examples, name);
    execFileSync('npm', ['ci', '--no-audit', '--no-fund'], { cwd, env: environment, stdio: 'inherit', timeout: 300000 });
    execFileSync('npm', ['run', mode], { cwd, env: environment, stdio: 'inherit', timeout: 600000 });
    if (mode === 'check') {
      execFileSync('npm', ['run', 'quickstart'], { cwd, env: environment, stdio: 'inherit', timeout: 600000 });
    }
  }
} finally {
  if (scratch) rmSync(scratch, { recursive: true, force: true });
}
