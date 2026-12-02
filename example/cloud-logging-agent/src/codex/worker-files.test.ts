import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { loadWorkerFiles } from './worker-files.js';

test('only allowlisted worker files cross the application boundary', async () => {
  await loadWorkerFiles({ workspace: '/workspace',
    load: async directory => { assert.deepEqual(readdirSync(directory).sort(), ['mcp.mjs', 'package-lock.json', 'package.json', 'probe.mjs', 'run.mjs']); },
    run: async () => '', setup: async () => ({ exitCode: 0, seconds: 0, timedOut: false }),
    isolate: async () => { throw Error('Not used'); } });
});
