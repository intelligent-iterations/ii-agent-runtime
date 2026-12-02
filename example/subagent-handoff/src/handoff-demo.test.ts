import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { exampleRoot, loadModelSettings } from './handoff-settings.js';
import { demoCostLine } from './handoff-demo.js';

const settings = loadModelSettings(join(exampleRoot(), 'config.example.json'));

test('one demo run costs at most $4 at the example rates: 4 agent runs, each limited to 16 requests and $1', () => {
  assert.deepEqual(settings, { model: 'gpt-5.6-terra', inputMicrousdPerMillionTokens: 2_000_000, outputMicrousdPerMillionTokens: 12_000_000 });
  assert.equal(demoCostLine(settings), 'OpenAI model gpt-5.6-terra at $2.00 input / $12.00 output per 1M tokens. ' +
    'Each of the 4 agent runs is limited to 16 requests and $1.00, so this demo costs at most $4.00.');
  // At lower rates, 16 worst-case requests (64,000 input and 4,000 output tokens each) cost less than the $1 cap.
  assert.match(demoCostLine({ model: 'cheap', inputMicrousdPerMillionTokens: 100_000, outputMicrousdPerMillionTokens: 400_000 }),
    /limited to 16 requests and \$0\.13, so this demo costs at most \$0\.51\.$/);
});
