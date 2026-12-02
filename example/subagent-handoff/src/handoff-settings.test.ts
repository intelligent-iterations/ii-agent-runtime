import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_TASK, loadConfig } from './handoff-settings.js';
import { withSampleWorkspace } from '../test/fixtures/workspace.js';

test('config problems are listed together; the key is checked last and only for live runs', () => withSampleWorkspace(root => {
  const config = join(root, '..', `handoff-config-${process.pid}.json`);
  const write = (value: unknown) => writeFileSync(config, JSON.stringify(value));
  const key = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  try {
    write({ project: root, testScript: 'tset', coderWritablePaths: ['./src/cart.js', 'src/*.js', 'src', 'cart.js'], model: 'YOUR_MODEL' });
    assert.throws(() => loadConfig(config, { live: false, broad: false }), (error: Error) =>
      /4 problem/.test(error.message) && /"tset" is not a script/.test(error.message) && /pattern/.test(error.message) &&
      /directory/.test(error.message) && /did you mean src\/cart\.js/.test(error.message) && !/OPENAI_API_KEY/.test(error.message));
    assert.throws(() => loadConfig(config, { live: true, broad: false }), (error: Error) =>
      /8 problem/.test(error.message) && /OPENAI_API_KEY is not set/.test(error.message.split('\n').at(-1)!));
    write({ project: root, coderWritablePaths: ['./src/cart.js'] });
    const loaded = loadConfig(config, { live: false, broad: false });
    assert.deepEqual(loaded.writable, ['src/cart.js']); assert.equal(loaded.task, DEFAULT_TASK);
    mkdirSync(join(root, 'tools', 'subagent-handoff'), { recursive: true });
    assert.throws(() => loadConfig(config, { live: false, broad: false, exampleRoot: join(root, 'tools', 'subagent-handoff') }),
      /this example folder is inside the project \(tools\/subagent-handoff\)/);
    assert.throws(() => loadConfig(join(root, 'missing.json'), { live: false, broad: false }), /Config file not found/);
  } finally { rmSync(config, { force: true }); if (key !== undefined) process.env.OPENAI_API_KEY = key; }
}));
