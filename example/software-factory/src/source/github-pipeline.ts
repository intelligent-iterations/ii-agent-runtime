import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createGitHubApi, getRecord, record, GitHubError, type GitHubApi } from '../github/github-api.js';
import { cloneRepository } from './github-checkout.js';
import { createInstallationIssuer, type InstallationToken } from '../github/github-app-auth.js';
import type { ActionsIdentity } from '../intake/github-authorization.js';
import { authorizeIssueTask, type IssueRequestReader, type IssueTriggerOptions } from '../intake/github-issue-intake.js';
import { githubOrderedAdmissionStore } from '../intake/github-admission-store.js';
import { githubConsumerNames } from './github-names.js';
import { consumerNames, type ConsumerIdentity } from '../hub/consumer-identity.js';
import { reserveInvocationOrdered, type OrderedAdmissionRequest } from '@intelligent-iterations/ii-agent-runtime/runtime';
import type { CompiledFactoryRuntime } from '../runtime.js';
import { ChangeRequestRefused, type Authorization, type Intake, type SourceHost } from '../execution/pipeline-ports.js';

export const githubServices = { createGitHubApi, createInstallationIssuer, authorizeIssueTask, githubOrderedAdmissionStore,
  reserveInvocationOrdered: (request: OrderedAdmissionRequest) => reserveInvocationOrdered(request), cloneRepository };
export type GitHubServices = typeof githubServices;
type Issuer = ReturnType<typeof createInstallationIssuer>;

const encodeBranch = (branch: string) => branch.split('/').map(encodeURIComponent).join('/');

/** What the run actually pushed: the task branch's commits and files ahead of the base, read from GitHub. */
export async function pushedWork(api: GitHubApi, repository: string, { branch, base }: { branch: string; base: string }) {
  const found = await api.request('GET', `/repos/${repository}/branches/${encodeBranch(branch)}`);
  if (found.status === 404) return { verified: true, branch, base, commits: 0, files: 0 };
  if (found.status !== 200) throw Error('Branch lookup failed');
  const compare = await getRecord(api, `/repos/${repository}/compare/${encodeURIComponent(base)}...${encodeURIComponent(branch)}`);
  const commits = Number(compare.ahead_by);
  return { verified: true, branch, base, commits: Number.isSafeInteger(commits) ? commits : 0, files: Array.isArray(compare.files) ? compare.files.length : 0 };
}

/** Opens the pull request for pushed work; an existing one is reused. A refusal keeps GitHub's status and short reason. */
export async function openPullRequest(api: GitHubApi, repository: string, pullRequest: { branch: string; base: string; title: string; body: string }) {
  const created = await api.request('POST', `/repos/${repository}/pulls`, { title: pullRequest.title, head: pullRequest.branch, base: pullRequest.base, body: pullRequest.body });
  if (created.status === 201) return { number: Number(record(created.body).number), url: String(record(created.body).html_url) };
  const existing = await api.request('GET', `/repos/${repository}/pulls?state=open&head=${repository.split('/')[0]}:${encodeURIComponent(pullRequest.branch)}`);
  const [open] = Array.isArray(existing.body) ? existing.body.map(record) : [];
  if (open) return { number: Number(open.number), url: String(open.html_url) };
  const detail = record(created.body);
  const errors = Array.isArray(detail.errors) ? detail.errors.map(entry => record(entry).message).filter(message => typeof message === 'string') : [];
  // GitHub-authored text, never repository content; stripped of markup for the reply.
  const reason = [detail.message, ...errors].filter(text => typeof text === 'string' && text).join(': ');
  throw new ChangeRequestRefused(created.status, reason.replace(/[^\x20-\x7e]/g, ' ').replace(/[`<>[\]]/g, '').slice(0, 200));
}

/**
 * The GitHub App installation, held in one closure: the intake reads with a token that cannot write, the worker gateway
 * gets repository-scoped tokens, and the change-request token stays here. The App key is dropped once grants exist.
 */
export function githubSourceHost(compiled: CompiledFactoryRuntime, options: { consumer: ConsumerIdentity; privateKey: string; scratch: string;
  executablePath: string; services: GitHubServices }): SourceHost & { reader(): Promise<InstallationToken>; revoke(token: string): Promise<void> } {
  const { source } = compiled.configuration;
  const target = source.repository;
  let privateKey = options.privateKey;
  let issuer: Issuer | undefined;
  let reader: InstallationToken | undefined;
  let writer: InstallationToken | undefined;
  let delivery: InstallationToken | undefined;
  const open = () => issuer ??= installationIssuer(options.services, source, () => privateKey);
  const api = (token: string, maxRequests: number) => options.services.createGitHubApi({ credential: () => token, maxRequests });
  return {
    name: 'github-tokens',
    target,
    author: { name: consumerNames(options.consumer).authorName, email: githubConsumerNames(options.consumer).authorEmail },
    workerAccess: githubWorkerAccess,
    async reader() { return reader ??= await open().issue(target, { contents: 'read' }); },
    async revoke(token) { await open().revoke(token); },
    async baseExists(base) {
      return repositoryBranchExists(api((await this.reader()).token, 5), target, base);
    },
    checkout(base) {
      return checkoutRepository({ target, base, read: () => this.reader() }, options);
    },
    async workerGrants() {
      // Only what the configuration grants; pushing the task branch needs contents: write and nothing else.
      const grants = [writer = await open().issue(target, source.permissions ?? { contents: 'write' })];
      for (const grant of source.additionalRepositories) grants.push(await open().issue(grant.repository, grant.permissions));
      delivery = await issuePullRequestToken(open(), target);
      privateKey = '';
      return grants;
    },
    canDeliver: () => delivery !== undefined,
    verifyPush: async (branch, base) => pushedWork(api(requireCredential(writer, 'No run credential'), 5), target, { branch, base }),
    openChangeRequest: async input => openPullRequest(api(requireCredential(delivery, 'No pull request credential'), 3), target, input),
    async close() { privateKey = ''; if (issuer) await issuer.close(); },
  };
}

function requireCredential(credential: InstallationToken | undefined, message: string): string {
  if (!credential) throw Error(message);
  return credential.token;
}

async function repositoryBranchExists(api: GitHubApi, target: string, base: string): Promise<boolean> {
  const found = await api.request('GET', `/repos/${target}/branches/${encodeBranch(base)}`);
  if (found.status === 404) return false;
  if (found.status !== 200) throw Error('Base branch lookup failed');
  return true;
}

function issuePullRequestToken(issuer: Issuer, repository: string): Promise<InstallationToken | undefined> {
  // Older Apps lack the pull request permission. GitHub also needs contents read to compare the refs.
  return issuer.issue(repository, { contents: 'read', pull_requests: 'write' }).catch(() => undefined);
}

function installationIssuer(services: GitHubServices, source: CompiledFactoryRuntime['configuration']['source'], privateKey: () => string) {
  return services.createInstallationIssuer({
    appId: source.appId, installationId: source.installationId, owner: source.repository.split('/')[0]!,
    ...(source.requireAppOwner ? { requireAppOwner: true } : {}), privateKey,
  });
}

function githubWorkerAccess(endpoint: string): ReturnType<SourceHost['workerAccess']> {
  return { remotePrefix: 'https://github.com/', gatewayPrefix: `${endpoint}/git/`,
      notes: `GitHub API access is available at ${endpoint}/github/OWNER/REPOSITORY/PATH using the AGENT_GATEWAY_TOKEN bearer token. ` +
        'Git remotes at https://github.com/ are configured through the same gateway. Only configured repositories are accessible.' };
}

async function checkoutRepository({ target, base, read }: {
  target: string; base: string | undefined; read(): Promise<InstallationToken>;
}, options: { scratch: string; executablePath: string; services: GitHubServices }) {
  // Read-only and on the host: the worker receives files, never the token that fetched them.
  const owner = randomBytes(16).toString('hex');
  const directory = join(options.scratch, `agent-runtime-source-${owner}`);
  mkdirSync(directory, { mode: 0o700 });
  writeFileSync(join(directory, '.owner'), owner, { flag: 'wx', mode: 0o600 });
  const dispose = async () => {
    if (realpathSync(directory) !== directory || readFileSync(join(directory, '.owner'), 'utf8') !== owner) throw Error('Checkout ownership changed');
    rmSync(directory, { recursive: true });
  };
  try {
    const path = await options.services.cloneRepository({ repository: target, ...(base ? { base } : {}), token: (await read()).token,
      directory, executablePath: options.executablePath });
    return { directory: path, dispose };
  } catch (error) { await dispose().catch(() => undefined); throw error; }
}

const decision = (authorizationResult: { decision: { allowed: boolean; reason: string; subjectId: string }; evidence: { currentInputDigest: string; subjectId: string; actorId: string } }) =>
  ({ allowed: authorizationResult.decision.allowed, reason: authorizationResult.decision.reason, decision: authorizationResult.decision, subjectId: authorizationResult.evidence.subjectId,
    actorId: authorizationResult.evidence.actorId, inputDigest: authorizationResult.evidence.currentInputDigest });

/** A task filed as an issue in the control repository whose workflow `run` is executing, naming the repository to change. */
export function githubIssueIntake(compiled: CompiledFactoryRuntime, options: { api: GitHubApi; run: ActionsIdentity; event: unknown;
  current: CompiledFactoryRuntime; source: ReturnType<typeof githubSourceHost>; consumer: ConsumerIdentity; readRequest: IssueRequestReader;
  trigger: IssueTriggerOptions; services: GitHubServices }): Intake {
  const target = compiled.configuration.source.repository;
  let readerToken: string | undefined;
  let unreachable = false;
  const check = async (): Promise<Authorization> => {
    const reader = await options.source.reader().catch(error => {
      if (error instanceof GitHubError && error.code === 'ISSUANCE') unreachable = true;
      throw error;
    });
    readerToken = reader.token;
    // Verification reads the target with a token that cannot write; the agent's write token comes after admission.
    const authorizationResult = await options.services.authorizeIssueTask({ control: options.api, target: options.services.createGitHubApi({ credential: () => reader.token, maxRequests: 60 }),
      run: options.run, event: options.event, repository: target, compiled, current: options.current, consumer: options.consumer,
      readRequest: options.readRequest, options: options.trigger });
    return { ...decision(authorizationResult), task: authorizationResult.task, base: authorizationResult.base, defaultBranch: authorizationResult.defaultBranch };
  };
  return {
    runId: String(options.run.runId), attempt: options.run.attempt, resource: options.run.repository,
    get unreachable() { return unreachable; },
    authorize: check,
    async confirm(first) {
      const again = await check();
      if (!again.allowed || again.inputDigest !== first.inputDigest) return { ...again, allowed: false };
      if (readerToken) await options.source.revoke(readerToken);
      return again;
    },
    // One budget per control repository: every launch reserves against the repository that received the issue.
    admit: (first, policyDigest, now) => options.services.reserveInvocationOrdered({
      store: options.services.githubOrderedAdmissionStore(options.api, options.run, options.consumer),
      limits: compiled.configuration.limits,
      input: { resource: options.run.repository, subjectId: first.subjectId, runId: String(options.run.runId),
        attempt: options.run.attempt, inputDigest: first.inputDigest, policyDigest },
      now,
    }),
  };
}
