import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compileFactoryRuntime } from '../runtime.js';
import { createGitHubApi } from '../github/github-api.js';
import { authorizeIssueTask, type IssueRequestReader, type IssueTriggerOptions } from './github-issue-intake.js';
import type { ConsumerIdentity } from '../hub/consumer-identity.js';
import { fixture, issueOptions } from '../../test/pipeline-fixture.js';

// A neutral consumer and request format: the runtime assumes nothing about who uses it or how their issues look.
const consumer: ConsumerIdentity = { name: 'sample-app', displayName: 'Sample App' };
const form = (repository: string, task = 'Fix the sample') => `repo: ${repository}\n\n${task}`;
const readRequest: IssueRequestReader = body => {
  const match = /^repo: ([a-z0-9-]+)$/m.exec(String(body));
  return { repository: match ? `example/${match[1]}` : undefined, base: undefined };
};

const control = { repository: 'example/control', repositoryId: 5, runId: 70, attempt: 1, workflowSha: 'a'.repeat(40) };
function scenario(mutation: string, setup: { policy?: ReturnType<typeof fixture>['launchPolicy']; target?: string; action?: string } = {}) {
  const name = setup.target ?? 'project';
  const input = { ...fixture(), source: { ...fixture().source, repository: `example/${name}` } };
  if (setup.policy) input.launchPolicy = setup.policy;
  const compiled = compileFactoryRuntime(input);
  const current = mutation === 'policy' ? compileFactoryRuntime({ ...input, instructions: `${input.instructions} Changed.` }) : compiled;
  const event = exampleIssueEvent(name, mutation, setup.action);
  return {
    control: controlApiFixture(name, mutation, event), target: targetApiFixture(name, mutation),
    compiled, current, event, repository: `example/${name}`,
  };
}

function exampleIssueEvent(name: string, mutation: string, requestedAction: string | undefined) {
  const author = { id: 20, login: 'example-user' };
  const issue = { id: 300, number: 3, title: 'Fix it', body: form(name), user: author, state: 'open', labels: [{ name: 'sample:approve' }] };
  const action = requestedAction ?? (mutation === 'labeled' || mutation === 'label-denied' ? 'labeled' : mutation.startsWith('reopened') ? 'reopened' : 'opened');
  const sender = mutation === 'reopened-other' || mutation === 'labeled' || mutation === 'label-denied' ? { id: 30, login: 'maintainer' } : author;
  return { action, label: { name: 'sample:approve' }, repository: { id: 5, full_name: 'example/control' }, issue, sender };
}

function controlApiFixture(name: string, mutation: string, { issue, sender }: ReturnType<typeof exampleIssueEvent>) {
  return createGitHubApi({ credential: () => 'synthetic-control-token', fetch: async url => {
    const path = new URL(String(url)).pathname;
    if (path === '/repos/example/control') return Response.json({ id: 5, default_branch: 'main' });
    if (path === '/repos/example/control/actions/runs/70') return Response.json({ id: 70, run_number: mutation === 'startup-limit' ? 21 : 1, run_attempt: 1,
      event: mutation === 'event' ? 'workflow_dispatch' : 'issues', head_sha: 'a'.repeat(40), path: '.github/workflows/sample-app.yml',
      actor: mutation === 'actor' ? { id: 99, login: 'someone' } : sender, triggering_actor: sender });
    if (path === '/repos/example/control/issues/3') return Response.json({ ...issue,
      body: mutation === 'retarget' ? form('other-repo') : mutation === 'edited' ? form(name, 'Different task') : issue.body });
    throw Error(`Unexpected control repository request ${path}`);
  } });
}

function targetApiFixture(name: string, mutation: string) {
  return createGitHubApi({ credential: () => 'synthetic-read-token', fetch: async url => {
    const path = new URL(String(url)).pathname;
    if (path === `/repos/example/${name}`) return Response.json({ id: name === 'control' ? 5 : 101, full_name: `example/${name}`, archived: mutation === 'archived', disabled: false, default_branch: 'main' });
    const permission = new RegExp(`^/repos/example/${name}/collaborators/([a-z-]+)/permission$`).exec(path);
    if (permission) {
      const user = permission[1] === 'maintainer' ? 30 : 20;
      const level = mutation === 'revoked' || (mutation === 'label-denied' && user === 30) ? 'read' : 'write';
      return Response.json({ user: { id: user }, permission: level, role_name: level });
    }
    throw Error(`Unexpected target request ${path}`);
  } });

}
const fixedClock = () => 1_000_000;
const authorize = (state: ReturnType<typeof scenario>, triggerOptions: IssueTriggerOptions = issueOptions, repository = state.repository) =>
  authorizeIssueTask({ ...state, run: control, repository, consumer, readRequest, options: triggerOptions, now: fixedClock });

test('an issue starts an agent only for a verified run, a stable target and an actor with access to that target', async () => {
  const expectations: Record<string, boolean | 'throws'> = { none: true, revoked: false, policy: false, edited: false, 'reopened-author': true, 'reopened-other': false,
    actor: 'throws', event: 'throws', 'startup-limit': 'throws', retarget: 'throws', archived: 'throws' };
  for (const [mutation, expected] of Object.entries(expectations)) {
    const operation = authorize(scenario(mutation));
    if (expected === 'throws') await assert.rejects(operation, /GitHub request failed/, mutation);
    else assert.equal((await operation).decision.allowed, expected, mutation);
  }
  const approval = { mode: 'maintainer-approval' as const, minimumPermission: 'write' as const, label: 'sample:approve' };
  const result = await authorize(scenario('labeled', { policy: approval }));
  assert.deepEqual([result.decision.allowed, result.evidence.event, result.targetId, result.base, result.defaultBranch], [true, 'approved', 101, 'main', 'main']);
  assert.deepEqual(result.task, { reference: 'issue-3', label: 'Issue #3', title: 'Fix it', body: form('project') });
  assert.equal((await authorize(scenario('label-denied', { policy: approval }))).decision.reason, 'approver-denied');
  const self = scenario('none');
  await assert.rejects(authorize(self, issueOptions, 'example/control'), /TARGET_MISMATCH/, 'the control repository itself is not a target by default');
  const granted = compileFactoryRuntime({ ...fixture(), source: { ...fixture().source, repository: 'example/project',
    additionalRepositories: [{ repository: 'example/control', permissions: { contents: 'write' } }] } });
  await assert.rejects(authorize({ ...self, compiled: granted, current: granted }), /TARGET_MISMATCH/, 'nor is it reachable as an additional repository');
});

test('a consumer may take issues in the repository they change, and choose which issue actions count', async () => {
  const same = scenario('none', { target: 'control' });
  await assert.rejects(authorize(same), /TARGET_MISMATCH/);
  const allowed = await authorize(same, { ...issueOptions, allowControlTarget: true });
  assert.deepEqual([allowed.decision.allowed, allowed.targetId], [true, 5]);
  const edited = scenario('none', { action: 'edited' });
  await assert.rejects(authorize(edited), /EVENT_IDENTITY/, 'editing does not submit unless the consumer says so');
  assert.equal((await authorize(edited, { ...issueOptions, submitActions: ['opened', 'edited'] })).decision.allowed, true);
  const approval = { mode: 'maintainer-approval' as const, minimumPermission: 'write' as const, label: 'sample:approve' };
  await assert.rejects(authorize(scenario('labeled', { policy: approval }), { ...issueOptions, approveByLabel: false }), /EVENT_IDENTITY/);
  await assert.rejects(authorize(scenario('none'), { ...issueOptions, submitActions: ['closed' as never] }), /TRIGGER_OPTIONS/);
});
