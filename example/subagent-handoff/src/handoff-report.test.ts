import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildControl, testFile } from './handoff-report.js';

test('analysis notes cover default test runner file names and tool configs', () => {
  for (const path of ['test.js', 'lib/links_test.js', 'lib/links-test.mjs', 'lib/test-links.js', 'src/a.spec.ts', '__tests__/a.js'])
    assert.ok(testFile.test(path), path);
  for (const path of ['src/contest.js', 'src/latest.js', 'src/testing.js']) assert.ok(!testFile.test(path), path);
  for (const path of ['package.json', 'apps/web/package.json', 'jest.config.js', 'vitest.config.mts', 'tsconfig.build.json', 'pnpm-lock.yaml'])
    assert.ok(buildControl.test(path), path);
  assert.ok(!buildControl.test('src/handoff-settings.js'));
});
