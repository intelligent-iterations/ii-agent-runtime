import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkGcpTokenFile } from './service-account-evidence.js';

test('an unreadable GCP reader token names the setup command', () => {
  const directory = mkdtempSync(join(tmpdir(), 'boundary-gcp-'));
  try {
    const token = join(directory, 'token');
    assert.throws(() => checkGcpTokenFile(token), /--gcp-token-file \S+ cannot be read\. Create it with: gcloud auth print-access-token >/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
