import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hostLine } from './host-diagnostics.js';

test('host diagnostics redact tokens and cap line length while preserving help links', () => {
  const long = hostLine(`Google credentials unavailable: ${'word '.repeat(100)}`);
  assert.equal(long.length, 200); assert.ok(long.endsWith('...'));
  assert.equal(hostLine(`token ${'A1b2'.repeat(20)} end`), 'token [redacted] end');
  assert.equal(hostLine('Could not load the default credentials. Browse to https://cloud.google.com/docs/authentication/getting-started for more information.'),
    'Could not load the default credentials. Browse to https://cloud.google.com/docs/authentication/getting-started for more information.');
});
