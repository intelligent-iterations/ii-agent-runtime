import { type CompiledFactoryRuntime } from '../runtime.js';
import { authorizeInvocation, type InvocationEvidence, type InvocationPolicy } from './invocation-authorization.js';
import type { ConsumerIdentity } from '../hub/consumer-identity.js';
import type { PipelineTask } from '../execution/pipeline-ports.js';
import { getRecord, GitHubError, positiveId, record, type GitHubApi } from '../github/github-api.js';
import { capabilitiesForPermission, issueInput, login, type ActionsIdentity } from './github-authorization.js';
import { githubConsumerNames } from '../source/github-names.js';

/**
 * GitHub issue intake: a task is an issue filed in a control repository, whose own workflow holds the App key and the
 * model key. The issue names the repository to change (the target), and the filer must currently have the configured
 * access to it. The consumer owns the issue form, so it supplies `readRequest`: the repository and base branch an issue
 * body names.
 */
export type IssueRequestReader = (body: unknown) => { repository: string | undefined; base: string | undefined | null };

export type SubmitAction = 'opened' | 'reopened' | 'edited';
/** How a consumer uses issues. Everything here is the consumer's choice; the defaults suit a separate control repository. */
export interface IssueTriggerOptions {
  /** Issue actions that submit the task as the person acting. Defaults to opened and reopened (reopening retries). */
  submitActions?: SubmitAction[];
  /** Whether adding a label counts as approval, for the maintainer-approval launch policy. Defaults to true. */
  approveByLabel?: boolean;
  /** Runs of the consumer's workflow, and attempts per run, that may start before any admission check. */
  startLimits: { maxRunNumber: number; maxAttempts: number };
  /**
   * Allow the control repository itself to be the target, for consumers that take issues in the repository they
   * change. Off by default: the agent then holds a write token for the repository whose workflow launched it. An App
   * token cannot change workflow files without the `workflows` permission, and the run only pushes a task branch.
   */
  allowControlTarget?: boolean;
}

const SUBMIT_ACTIONS: SubmitAction[] = ['opened', 'reopened', 'edited'];
export function issueTriggerActions(triggerOptions: IssueTriggerOptions): { submit: SubmitAction[]; approve: string[] } {
  const submit = triggerOptions.submitActions ?? ['opened', 'reopened'];
  if (!submit.length || submit.some(action => !SUBMIT_ACTIONS.includes(action))) throw new GitHubError('TRIGGER_OPTIONS');
  return { submit, approve: triggerOptions.approveByLabel === false ? [] : ['labeled'] };
}

/** The task as the pipeline sees it: `issue-<number>` names the branch, and the agent reads `Issue #<number>`. */
export function issueTask(issue: Record<string, unknown>): PipelineTask {
  const number = positiveId(issue.number);
  return { reference: `issue-${number}`, label: `Issue #${number}`, title: String(issue.title), body: issue.body === null ? '' : String(issue.body) };
}

interface IssueAuthorizationRequest {
  control: GitHubApi; target: GitHubApi; run: ActionsIdentity; event: unknown; repository: string;
  compiled: CompiledFactoryRuntime; current: CompiledFactoryRuntime; consumer: ConsumerIdentity; readRequest: IssueRequestReader;
  options: IssueTriggerOptions; now?: () => number;
}
interface IssueSnapshot {
  originalIssue: Record<string, unknown>;
  issue: Record<string, unknown> & { labels: unknown[] };
  actor: Record<string, unknown>;
  triggering: Record<string, unknown>;
  approval: boolean;
  label: unknown;
}

/** Verify the event and its current issue, repository, and actor identities before applying policy. */
export async function authorizeIssueTask(authorizationRequest: IssueAuthorizationRequest) {
  const now = authorizationRequest.now ?? Date.now;
  const started = now();
  const workflowPath = githubConsumerNames(authorizationRequest.consumer).workflowPath;
  const actions = issueTriggerActions(authorizationRequest.options);
  assertTargetPolicy(authorizationRequest);
  const snapshot = await readIssueSnapshot(authorizationRequest, { actions, workflowPath });
  const requestedBase = boundBase(authorizationRequest, snapshot);
  const destination = await targetRepository(authorizationRequest);
  const evidence = await issueEvidence(authorizationRequest, snapshot, { started, targetId: destination.id });
  const policy = invocationPolicy(authorizationRequest.current.configuration.launchPolicy);
  const base = requestedBase ?? destination.defaultBranch;
  return { decision: authorizeInvocation(policy, evidence, { target: evidence.resource, now: now() }), evidence,
    targetId: destination.id, base, defaultBranch: destination.defaultBranch, task: issueTask(snapshot.issue) };
}

function assertTargetPolicy({ run, options, repository, compiled, current }: IssueAuthorizationRequest): void {
  if (!/^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9_.-]*$/.test(run.repository) || !/^[a-f0-9]{40}$/.test(run.workflowSha)) throw new GitHubError('RUN_IDENTITY');
  for (const id of [run.repositoryId, run.runId, run.attempt, options.startLimits.maxRunNumber, options.startLimits.maxAttempts]) positiveId(id);
  if (repository === run.repository && options.allowControlTarget !== true) throw new GitHubError('TARGET_MISMATCH');
  for (const policy of [compiled, current]) {
    const source = policy.configuration.source;
    if (source.repository !== repository || source.additionalRepositories.some(grant => grant.repository === run.repository))
      throw new GitHubError('TARGET_MISMATCH');
  }
}

function validatedIssueEvent(rawEvent: unknown, run: ActionsIdentity, actions: ReturnType<typeof issueTriggerActions>) {
  const event = record(rawEvent);
  const repository = record(event.repository);
  const action = String(event.action);
  if (repository.id !== run.repositoryId || String(repository.full_name).toLowerCase() !== run.repository
      || ![...actions.submit, ...actions.approve].includes(action)) throw new GitHubError('EVENT_IDENTITY');
  return { event, approval: actions.approve.includes(action), issue: record(event.issue), sender: record(event.sender) };
}

async function readIssueSnapshot(authorizationRequest: IssueAuthorizationRequest,
  { actions, workflowPath }: { actions: ReturnType<typeof issueTriggerActions>; workflowPath: string }): Promise<IssueSnapshot> {
  const { control, run } = authorizationRequest;
  const { event, approval, issue: originalIssue, sender } = validatedIssueEvent(authorizationRequest.event, run, actions);
  const controlRepo = await getRecord(control, `/repos/${run.repository}`);
  if (controlRepo.id !== run.repositoryId || typeof controlRepo.default_branch !== 'string') throw new GitHubError('REPOSITORY_STATE');
  const { actor, triggering } = await boundWorkflowRun(authorizationRequest, { sender, workflowPath, defaultBranch: controlRepo.default_branch });
  const issue = await getRecord(control, `/repos/${run.repository}/issues/${positiveId(originalIssue.number)}`);
  if (issue.id !== originalIssue.id || !Array.isArray(issue.labels)) throw new GitHubError('ISSUE_IDENTITY');
  return { originalIssue, issue: issue as IssueSnapshot['issue'], actor, triggering, approval,
    label: approval ? event.label : undefined };
}

async function boundWorkflowRun(authorizationRequest: IssueAuthorizationRequest, { sender, workflowPath, defaultBranch }: {
  sender: Record<string, unknown>; workflowPath: string; defaultBranch: string;
}) {
  const { run: identity, options } = authorizationRequest;
  const run = await getRecord(authorizationRequest.control, `/repos/${identity.repository}/actions/runs/${identity.runId}`);
  if (positiveId(run.run_number) > options.startLimits.maxRunNumber || identity.attempt > options.startLimits.maxAttempts)
    throw new GitHubError('WORKFLOW_START_LIMIT');
  const actor = record(run.actor);
  const triggering = record(run.triggering_actor);
  if (!matchesRun(run, identity) || !sameActor(actor, sender)
    || ![workflowPath, `${workflowPath}@refs/heads/${defaultBranch}`].includes(String(run.path))) throw new GitHubError('RUN_IDENTITY');
  return { actor, triggering };
}

function matchesRun(run: Record<string, unknown>, identity: ActionsIdentity): boolean {
  return run.id === identity.runId && run.run_attempt === identity.attempt && run.event === 'issues' && run.head_sha === identity.workflowSha;
}

function sameActor(actor: Record<string, unknown>, sender: Record<string, unknown>): boolean {
  return actor.id === sender.id && String(actor.login).toLowerCase() === String(sender.login).toLowerCase();
}

function boundBase({ readRequest, repository }: IssueAuthorizationRequest, snapshot: IssueSnapshot): string | undefined {
  const original = readRequest(snapshot.originalIssue.body);
  const current = readRequest(snapshot.issue.body);
  if (original.repository !== repository || current.repository !== repository || original.base !== current.base || current.base === null)
    throw new GitHubError('TARGET_BINDING');
  return current.base;
}

async function targetRepository({ target, repository }: IssueAuthorizationRequest): Promise<{ id: number; defaultBranch: string }> {
  const destination = await getRecord(target, `/repos/${repository}`);
  if (String(destination.full_name).toLowerCase() !== repository || destination.archived !== false || destination.disabled !== false ||
      typeof destination.default_branch !== 'string') throw new GitHubError('TARGET_STATE');
  return { id: positiveId(destination.id), defaultBranch: destination.default_branch };
}

async function issueEvidence(authorizationRequest: IssueAuthorizationRequest, snapshot: IssueSnapshot,
  { started, targetId }: { started: number; targetId: number }): Promise<InvocationEvidence> {
  const { run, compiled, current } = authorizationRequest;
  const { issue, originalIssue, actor, triggering, approval } = snapshot;
  return {
    resource: `repository:${targetId}`, subjectId: `issue:${positiveId(issue.id)}`,
    event: approval ? 'approved' : 'submitted', actorId: `user:${positiveId(actor.id)}`,
    authorId: `user:${positiveId(record(issue.user).id)}`,
    actorCapabilities: current.configuration.launchPolicy.mode === 'any-author' ? [] : await actorPermissions(authorizationRequest, actor),
    currentLabels: issue.labels.map(label => typeof label === 'string' ? label : String(record(label).name)),
    ...(approval ? { label: String(record(snapshot.label).name) } : {}),
    originalInputDigest: issueInput(originalIssue, run.repositoryId), currentInputDigest: issueInput(issue, run.repositoryId),
    policyDigest: compiled.setupDigest, currentPolicyDigest: current.setupDigest,
    observedAt: started, open: issue.state === 'open', runId: String(run.runId), attempt: run.attempt,
    ...(run.attempt > 1 ? { rerun: { actorId: `user:${positiveId(triggering.id)}`, capabilities: await actorPermissions(authorizationRequest, triggering) } } : {}),
  };
}

async function actorPermissions({ target, repository }: IssueAuthorizationRequest, user: Record<string, unknown>) {
  const value = await getRecord(target, `/repos/${repository}/collaborators/${encodeURIComponent(login(user.login))}/permission`);
  if (positiveId(record(value.user).id) !== positiveId(user.id)) throw new GitHubError('PERMISSION_IDENTITY');
  return capabilitiesForPermission(value.permission, value.role_name);
}

function invocationPolicy(selection: CompiledFactoryRuntime['configuration']['launchPolicy']): InvocationPolicy {
  if (selection.mode === 'any-author') return selection;
  const requiredCapability = `repository:${selection.minimumPermission}`;
  return selection.mode === 'maintainer-approval' ? { mode: selection.mode, requiredCapability, label: selection.label }
    : { mode: selection.mode, requiredCapability };
}
