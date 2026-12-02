import { test } from 'node:test';
import assert from 'node:assert/strict';
import { filterFor, messageOf, summarize, type Scope } from './cloud-logging-query.js';

const scope: Scope = { project: 'ii-demo-checkout', resourceType: 'cloud_function', resource: 'checkout' };

test('summary groups messages, cleans control characters and reads every payload shape', () => {
  const result = summarize({ entries: [
    { insertId: 'b', timestamp: new Date(2000).toISOString(), severity: 'ERROR', textPayload: '\u001b[31mError: order 456 timed out' },
    { insertId: 'a', timestamp: new Date(1000).toISOString(), severity: 'ERROR', textPayload: '\u001b[31mError: order 456 timed out' },
  ], truncated: true }, scope, { start: 0, end: 3000 });
  assert.equal(result.errors.length, 1); assert.equal(result.errors[0]!.count, 2);
  assert.equal(result.errors[0]!.firstSeen, new Date(1000).toISOString());
  assert.equal(result.errors[0]!.lastSeen, new Date(2000).toISOString());
  assert.ok(!JSON.stringify(result).includes('\\u001b'));
  assert.ok(result.errors[0]!.references[0]!.url.includes('insertId%3D%22b%22'));
  assert.ok(result.errors[0]!.references[0]!.url.endsWith('?project=ii-demo-checkout'));
  assert.equal(result.truncated, true);
  assert.equal(messageOf({ jsonPayload: { message: 'json message', code: 7 } }), 'json message (code: 7)');
  assert.equal(messageOf({ jsonPayload: { message: 'error captured', event: { errorType: 'firestore_timeout', requestId: 'r-1' } } }),
    'error captured (errorType: firestore_timeout)');
  // Cloud Run request logs have only httpRequest; the query string never reaches the summary.
  assert.equal(messageOf({ httpRequest: { requestMethod: 'POST', requestUrl: 'https://api-x.a.run.app/v1/jobs?token=secret', status: 503 } }),
    'HTTP 503 POST /v1/jobs');
  assert.equal(messageOf({}), '(no message)');
  assert.equal(messageOf({ protoPayload: { status: { message: 'PERMISSION_DENIED' } } }), 'PERMISSION_DENIED');
  assert.equal(messageOf({ jsonPayload: { code: 7 } }), '{"code":7}');
  assert.equal(summarize({ entries: [], truncated: false }, scope, { start: 0, end: 1000 }).matchedEntries, 0);
  assert.equal(filterFor(scope, 0, 1000), 'resource.type="cloud_function" AND resource.labels.function_name="checkout" AND ' +
    'severity>=ERROR AND timestamp>="1970-01-01T00:00:00.000Z" AND timestamp<"1970-01-01T00:00:01.000Z"');
  assert.equal(filterFor({ ...scope, resourceType: 'cloud_run_revision' }, 0, 1000).startsWith(
    'resource.type="cloud_run_revision" AND resource.labels.service_name="checkout"'), true);

});
