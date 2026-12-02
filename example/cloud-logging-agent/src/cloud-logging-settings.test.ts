import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validateCodexSettings, parseCloudLoggingSettings } from './cloud-logging-settings.js';

const example = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
const filled = { ...example, project: 'ii-demo-shop', resource: 'checkout' };

test('config.example.json placeholders fail by field; the prefilled model and rates are valid', () => {
  assert.throws(() => parseCloudLoggingSettings(example), /Set "project" in config\.json/);
  assert.throws(() => parseCloudLoggingSettings({ ...example, project: 'ii-demo-shop' }), /Set "resource" in config\.json/);
  assert.throws(() => parseCloudLoggingSettings({ ...filled, resourceType: 'gce_instance' }), /Set "resourceType"/);
  const settings = parseCloudLoggingSettings(filled);
  assert.doesNotThrow(() => validateCodexSettings(settings));
  assert.equal(settings.model, 'gpt-5.6-terra');
  for (const key of ['inputMicrousdPerMillionTokens', 'outputMicrousdPerMillionTokens']) {
    assert.throws(() => validateCodexSettings(parseCloudLoggingSettings({ ...filled, [key]: 0 })), new RegExp(`Set ${key}`));
    assert.throws(() => validateCodexSettings(parseCloudLoggingSettings({ ...filled, [key]: undefined })), new RegExp(`Set ${key}`));
  }
  assert.throws(() => validateCodexSettings(parseCloudLoggingSettings({ ...filled, model: 'YOUR_CODEX_MODEL' })), /Set "model"/);
});

test('the CLI always reads Cloud Logging: there is no emulator setting, and logView is kept', () => {
  const logView = 'locations/global/buckets/_Default/views/checkout-errors';
  assert.equal(parseCloudLoggingSettings({ ...filled, logView }).logView, logView);
  assert.throws(() => parseCloudLoggingSettings({ ...filled, emulatorEndpoint: 'http://127.0.0.1:4588' }), /Remove "emulatorEndpoint" from config\.json/);
});
