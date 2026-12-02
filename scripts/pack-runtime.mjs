import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const destination = process.argv[2] && resolve(process.argv[2]);
if (!destination) throw Error('Usage: node scripts/pack-runtime.mjs <destination-directory>');
const dependencies = join(root, 'node_modules');
if (!existsSync(dependencies)) throw Error('Run npm ci in the runtime checkout before packing.');

// npm pack runs prepare. Give that build its own checkout so packaging cannot replace a shared dist directory.
const stage = mkdtempSync(join(tmpdir(), 'ii-runtime-pack-'));
try {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const inputs = ['package.json', 'tsconfig.json', 'tsconfig.build.json', 'src', 'README.md',
    ...manifest.files.filter(path => path !== 'dist')];
  for (const path of inputs) cpSync(join(root, path), join(stage, path), { recursive: true });
  symlinkSync(dependencies, join(stage, 'node_modules'), 'junction');
  mkdirSync(destination, { recursive: true });
  const stdout = execFileSync('npm', ['pack', '--json', '--pack-destination', destination], {
    cwd: stage, encoding: 'utf8', timeout: 120000,
  });
  const [{ filename }] = JSON.parse(stdout);
  console.log(join(destination, filename));
} finally {
  rmSync(stage, { recursive: true, force: true });
}
