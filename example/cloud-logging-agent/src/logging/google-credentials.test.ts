import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gcpCredentials } from './google-credentials.js';

test('Application Default Credentials map to a short-lived token value', async () => {
  const credential = await gcpCredentials({ getClient: async () => ({ getAccessToken: async () => ({ token: 'ya29.adc' }), credentials: { expiry_date: 4102444800000 } }) })();
  assert.deepEqual(credential, { values: { accessToken: 'ya29.adc' }, expiresAt: 4102444800000 });
  const fallback = await gcpCredentials({ getClient: async () => ({ getAccessToken: async () => ({ token: 'ya29.adc' }) }) })();
  assert.ok(fallback.expiresAt > Date.now() && fallback.expiresAt <= Date.now() + 300000);
  await assert.rejects(gcpCredentials({ getClient: async () => ({ getAccessToken: async () => ({ token: null }) }) }, 1)(), /no access token/);
  let attempts = 0;
  const flaky = await gcpCredentials({ getClient: async () => ({ getAccessToken: async () => {
    if (++attempts === 1) throw Error('Request had insufficient authentication scopes.');
    return { token: 'ya29.second' };
  } }) }, 1)();
  assert.equal(flaky.values.accessToken, 'ya29.second'); assert.equal(attempts, 2);
});
