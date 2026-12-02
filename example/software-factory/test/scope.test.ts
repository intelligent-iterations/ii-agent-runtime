import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

function assertPackageImports(folders: string[], include: (file: string) => boolean) {
  const exampleRoot = dirname(import.meta.dirname);
  for (const folder of folders) {
    const directory = join(exampleRoot, folder);
    for (const entry of readdirSync(directory, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.ts') || !include(entry.name)) continue;
      const path = join(entry.parentPath, entry.name);
      const source = readFileSync(path, 'utf8');
      for (const [, specifier] of source.matchAll(/\bfrom ['"](\.[^'"]+)['"]/g)) {
        const target = relative(exampleRoot, resolve(entry.parentPath, specifier!));
        assert.ok(!isAbsolute(target) && target !== '..' && !target.startsWith(`..${sep}`), `${path}: ${specifier} reaches outside the example`);
      }
    }
  }
}

test('the Factory composes runtime adapters through the published package', () => {
  assertPackageImports(['src'], file => !file.endsWith('.test.ts'));
});

test('Factory tests reach the runtime through its package, never its source tree', () => {
  assertPackageImports(['src', 'test', 'test-contract'], file => file.endsWith('.test.ts'));
});
