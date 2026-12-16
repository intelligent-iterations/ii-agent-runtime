import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const root = resolve(import.meta.dirname, '..');
const collect = (directory: string): string[] => readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
  const path = join(directory, entry.name);
  return entry.isDirectory() ? collect(path) : entry.isFile() && entry.name.endsWith('.test.ts') ? [path] : [];
});
const tests = ['src', 'test'].flatMap(directory => collect(join(root, directory))).sort();
if (!tests.length) throw Error('No runtime tests found');
// Runs are recorded by default: tests that start one outside a history of their own must not reach the developer's.
const history = mkdtempSync(join(tmpdir(), 'runtime-test-history-'));
const result = spawnSync(process.execPath, ['--import', 'tsx', '--test', ...tests],
  { cwd: root, stdio: 'inherit', env: { ...process.env, II_RUNTIME_HISTORY_DIR: history } });
rmSync(history, { recursive: true, force: true });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
