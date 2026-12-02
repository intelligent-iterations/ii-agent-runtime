import assert from 'node:assert/strict';
import { test } from 'node:test';
import { finishedMessage } from './hub-messages.js';

test('a refused pull request is explained with GitHub\'s status and reason', () => {
  assert.match(finishedMessage({ status: 'worker-completed', push: { verified: true, branch: 'b', base: 'main', commits: 1, files: 1 },
    changeRequestError: 'refused', changeRequestRefusal: { status: 403, reason: 'Resource not accessible by integration' } }, { target: 'example/sample-project', runUrl: 'https://run' }),
  /GitHub refused to open it automatically \(HTTP 403: Resource not accessible by integration\)\./);
});
