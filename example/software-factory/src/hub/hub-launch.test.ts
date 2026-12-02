import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hubLaunchIdentity, launchFromHub, type HubLaunchAdapters } from './hub-launch.js';
import { hubLayout } from './hub-layout.js';

test('hub launch refuses anything but a hub issue event on a GitHub-hosted runner', () => {
  assert.throws(() => hubLaunchIdentity({}), /GitHub-hosted/);
  assert.throws(() => hubLaunchIdentity({ GITHUB_ACTIONS: 'true', RUNNER_OS: 'Linux', RUNNER_ENVIRONMENT: 'github-hosted', GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_SERVER_URL: 'https://github.com', GITHUB_API_URL: 'https://api.github.com' }), /hub workflow/);
});

test('hub launch refuses a layout its workflow cannot have named, before reading anything', async () => {
  const base: NodeJS.ProcessEnv = { GITHUB_ACTIONS: 'true', RUNNER_OS: 'Linux', RUNNER_ENVIRONMENT: 'github-hosted', GITHUB_EVENT_NAME: 'issues',
    GITHUB_SERVER_URL: 'https://github.com', GITHUB_API_URL: 'https://api.github.com', GITHUB_REPOSITORY: 'example/software-factory',
    GITHUB_WORKFLOW_SHA: 'a'.repeat(40), GITHUB_REPOSITORY_ID: '5', GITHUB_RUN_ID: '70', GITHUB_RUN_ATTEMPT: '1' };
  const adapters: HubLaunchAdapters = { github: { createGitHubApi: () => { throw Error('no request may be made'); } } };
  for (const [value, message] of [['next', /Unknown hub layout "next"; expected current or legacy/], ['Legacy', /Unknown hub layout/], ['', /Missing FACTORY_HUB_LAYOUT/],
    [undefined, /Missing FACTORY_HUB_LAYOUT/]] as const) {
    const workflowEnvironment = { ...base, FACTORY_GITHUB_TOKEN: 'synthetic-actions-key', ...(value === undefined ? {} : { FACTORY_HUB_LAYOUT: value }) };
    await assert.rejects(launchFromHub(workflowEnvironment, adapters), message, String(value));
  }
  assert.throws(() => hubLayout('agent-factory'), /Unknown hub layout/);
});
