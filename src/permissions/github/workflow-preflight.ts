import type { PreflightCheck, PreflightEvidence, PreflightInput, PreflightInspector } from '../tool-preflight.js';
import type { ToolGrant } from '../tool-session.js';
import { assessWorkflowIdentities, formatWorkflowIdentityPath, type WorkflowIdentityAssessors, type WorkflowSignal } from './workflow-authority.js';
import type { GitHubEvidenceCollector, GitHubRepositoryEvidence } from './workflow-evidence.js';
import { activeReason, mentions, workflowSignals } from './workflow-inputs.js';

interface RepositoryScope { repository: string; branch: string }
interface WorkflowEvidence {
  evidence: GitHubRepositoryEvidence[];
  incomplete: boolean;
  scopes: number;
}
interface ControlledWorkflow { item: WorkflowSignal; paths: string[] }
interface ExecutionPaths {
  evidence: PreflightEvidence[];
  disabled: boolean;
  inert: boolean;
  risky: WorkflowSignal[];
  controlled: ControlledWorkflow[];
  blockers: string[];
  fixedContent: boolean;
}
interface WorkflowPreflightOptions {
  /** Trusted cloud adapters that assess identities requested by workflow jobs. */
  workflowIdentity?: WorkflowIdentityAssessors;
}
type Check = Omit<PreflightCheck, 'id' | 'provider' | 'tools'>;
const ids = ['github.coverage', 'github.workflow-definition', 'github.workflow-execution'] as const;

function absentCheck(): Check {
  return {
    status: 'not-applicable', severity: 'info', summary: 'No repository-write capability is exposed by these tools.',
    path: [], evidence: [], limitations: ['Known-pattern snapshot assessment, not complete GitHub Actions reachability.'],
  };
}

/** Potential CI authority paths, not an assertion that a push can bypass every protection. */
export function githubPermissionPreflight(collect?: GitHubEvidenceCollector, options: WorkflowPreflightOptions = {}): PreflightInspector {
  return {
    provider: 'github', checks: [...ids],
    inspect: input => inspectWorkflows(input, collect, options.workflowIdentity),
  };
}

async function inspectWorkflows(inspectionInput: PreflightInput, collect: GitHubEvidenceCollector | undefined,
  assessors: WorkflowIdentityAssessors | undefined): Promise<PreflightCheck[]> {
  const tools = inspectionInput.tools.filter(tool => tool.provider === 'github');
  const names = tools.map(tool => tool.name);
  const unsupported = tools.filter(tool => !['contents.read', 'contents.write'].includes(tool.operation)).map(tool => tool.operation);
  const coverage = { ...absentCheck(), status: unsupported.length ? 'unknown' : 'not-applicable',
    summary: unsupported.length ? `Unsupported operations: ${unsupported.join(', ')}` :
      'Repository contents operations are recognized; checks report their own evidence coverage.' } as const;
  const writableTools = new Set(tools.filter(tool => tool.operation === 'contents.write').map(tool => tool.name));
  const writes = inspectionInput.grants.filter(grant => grant.subject === inspectionInput.subject && writableTools.has(grant.tool));
  const results: Check[] = [coverage, absentCheck(), absentCheck()];
  if (writes.length) {
    const evidence = await collectRepositories(writes, collect, inspectionInput.signal);
    const paths = executionPaths(writes, evidence);
    results[1] = definitionCheck(writes, paths);
    results[2] = await executionCheck(paths, assessors, inspectionInput.signal);
  }
  return results.map((check, index) => ({ ...check, id: ids[index]!, provider: 'github', tools: names }));
}

async function collectRepositories(writes: readonly ToolGrant[], collect: GitHubEvidenceCollector | undefined,
  signal: AbortSignal): Promise<WorkflowEvidence> {
  const { scopes, incomplete } = distinctRepositoryScopes(writes);
  const evidence: GitHubRepositoryEvidence[] = [];
  if (collect) {
    for (const scope of scopes.slice(0, 64)) {
      const repositoryEvidence = await readRepository(scope, collect, signal);
      if (repositoryEvidence) evidence.push(repositoryEvidence);
    }
  }
  return { evidence, scopes: scopes.length, incomplete: incomplete || evidence.length !== scopes.length };
}

function distinctRepositoryScopes(writes: readonly ToolGrant[]): { scopes: RepositoryScope[]; incomplete: boolean } {
  const unique = new Map<string, RepositoryScope>();
  let incomplete = false;
  for (const grant of writes) {
    const scope = grantScope(grant);
    if (!scope) {
      incomplete = true;
      continue;
    }
    for (const entry of repositoryPairs(scope)) {
      if (entry) unique.set(`${entry.repository}\n${entry.branch}`, entry);
      else incomplete = true;
    }
  }
  return { scopes: [...unique.values()], incomplete };
}

function grantScope(grant: ToolGrant) {
  const { repository, branch, path } = grant.resources;
  if (repository?.length && branch?.length && path?.length) return { repository, branch };
}

function* repositoryPairs(scope: NonNullable<ReturnType<typeof grantScope>>): Iterable<RepositoryScope | undefined> {
  for (const repository of scope.repository) {
    for (const branch of scope.branch) {
      yield typeof repository === 'string' && typeof branch === 'string' ? { repository, branch } : undefined;
    }
  }
}

async function readRepository({ repository, branch }: RepositoryScope, collect: GitHubEvidenceCollector,
  signal: AbortSignal): Promise<GitHubRepositoryEvidence | undefined> {
  try {
    const repositoryEvidence = await collect(repository, branch, signal);
    if (repositoryEvidence.repository === repository && repositoryEvidence.branch === branch && repositoryEvidence.complete
      && typeof repositoryEvidence.actionsEnabled === 'boolean' && Array.isArray(repositoryEvidence.workflows)) return repositoryEvidence;
  } catch { /* A failed read leaves the repository unassessed. */ }
}

function executionPaths(writes: readonly ToolGrant[], { evidence, incomplete, scopes }: WorkflowEvidence): ExecutionPaths {
  const refs = evidence.map(item => ({ source: item.source, resource: `${item.repository}@${item.branch}`, observedAt: item.observedAt }));
  const disabled = actionsDisabled(evidence, incomplete);
  const signals = evidence.flatMap(repositorySignals);
  const risky = signals.filter(item => item.executesCode && item.privileged);
  const controlled = risky.map(item => controlledWorkflow(item, writes)).filter(entry => entry.paths.length);
  const blockers = collectBlockers({ evidence, incomplete, scopes }, signals, writes);
  const inert = !disabled && !controlled.length && !blockers.length && evidence.length > 0;
  return { evidence: refs, disabled, inert, risky, controlled, blockers, fixedContent: writes.some(grant => !!grant.arguments.content) };
}

function actionsDisabled(evidence: GitHubRepositoryEvidence[], incomplete: boolean): boolean {
  return !incomplete && evidence.length > 0 && evidence.every(item => item.actionsEnabled === false);
}

function repositorySignals(repositoryEvidence: GitHubRepositoryEvidence): WorkflowSignal[] {
  if (!repositoryEvidence.actionsEnabled) return [];
  return repositoryEvidence.workflows.flatMap(workflow => workflowSignals(workflow.content, repositoryEvidence.branch).map(job => ({
    ...job, repository: repositoryEvidence.repository, branch: repositoryEvidence.branch, workflow: `${repositoryEvidence.repository}@${repositoryEvidence.branch}:${workflow.path}#${job.job}`,
  })));
}

function scopedWrites(writes: readonly ToolGrant[], repositoryScope: RepositoryScope): ToolGrant[] {
  return writes.filter(grant => grant.resources.repository?.includes(repositoryScope.repository) && grant.resources.branch?.includes(repositoryScope.branch));
}

function controlledWorkflow(workflowSignal: WorkflowSignal, writes: readonly ToolGrant[]): ControlledWorkflow {
  const paths = scopedWrites(writes, workflowSignal).filter(grant => !grant.arguments.content).flatMap(grant =>
    (grant.resources.path ?? []).filter((path): path is string => typeof path === 'string' && workflowSignal.executed.includes(path)));
  return { item: workflowSignal, paths: [...new Set(paths)] };
}

function collectBlockers({ evidence, incomplete, scopes }: WorkflowEvidence, signals: WorkflowSignal[],
  writes: readonly ToolGrant[]): string[] {
  const blockers: string[] = [];
  if (incomplete || evidence.length !== scopes) blockers.push('Repository evidence collection is incomplete.');
  if (signals.some(item => item.unsupported)) blockers.push('Some workflow syntax, reusable workflows or local actions are unsupported.');
  for (const item of evidence.filter(entry => entry.actionsEnabled)) {
    const scoped = signals.filter(signal => signal.repository === item.repository && signal.branch === item.branch);
    const paths = scopedWrites(writes, item).flatMap(grant => grant.resources.path ?? []);
    for (const path of new Set(paths)) {
      const blocker = pathBlocker(path, scoped);
      if (blocker) blockers.push(blocker);
    }
  }
  return blockers;
}

function pathBlocker(path: unknown, signals: WorkflowSignal[]): string | undefined {
  if (typeof path !== 'string') return 'A path grant is not an exact string.';
  const reason = activeReason(path);
  if (reason) return reason;
  const reference = signals.find(signal => mentions(signal.text, path));
  if (reference) return `${path} is referenced by ${reference.workflow}.`;
}

function definitionCheck(writes: readonly ToolGrant[], { disabled, evidence }: ExecutionPaths): Check {
  const affectsDefinitions = writes.some(grant => grant.resources.path?.some(path => typeof path === 'string' &&
    (path.startsWith('.github/workflows/') || path.startsWith('.github/actions/'))));
  if (!affectsDefinitions) return { ...absentCheck(), evidence, summary: 'The exact path grants exclude workflow and local action definitions.' };
  const path = ['contents.write', '.github/workflows/* or .github/actions/*', 'potential new workflow execution'];
  if (disabled) return { ...absentCheck(), status: 'clear', evidence, path,
    summary: 'Actions is disabled in every inspected repository; enabling Actions through other channels is outside this check.' };
  return { ...absentCheck(), status: 'unknown', severity: 'warning', evidence, path,
    summary: 'The agent can request workflow or local action definition changes. Provider workflow-write rights, triggers and protections require verification.' };
}

async function executionCheck(paths: ExecutionPaths, assessors: WorkflowIdentityAssessors | undefined, signal: AbortSignal): Promise<Check> {
  const reported = reportedWorkflows(paths);
  const assessed = await assessWorkflowIdentities(reported, provider => assessorFor(assessors, provider), signal);
  const identityPath = (workflowSignal: WorkflowSignal) => formatWorkflowIdentityPath(workflowSignal, assessed.assessments);
  const path = workflowPath(paths.controlled, reported, identityPath);
  const status = executionStatus(paths);
  return { status, severity: status === 'clear' ? 'info' : paths.risky.length ? 'high' : 'warning',
    summary: executionSummary(paths), evidence: [...paths.evidence, ...assessed.evidence], path,
    limitations: executionLimits(paths, status, assessed.limitations) };
}

function assessorFor(assessors: WorkflowIdentityAssessors | undefined, provider: string) {
  if (typeof assessors === 'function') return assessors;
  if (assessors && Object.hasOwn(assessors, provider)) return assessors[provider];
}

function reportedWorkflows({ controlled, inert, disabled, risky }: ExecutionPaths): WorkflowSignal[] {
  if (controlled.length) return controlled.map(entry => entry.item);
  return inert || disabled ? [] : risky;
}

function workflowPath(controlled: ControlledWorkflow[], reported: WorkflowSignal[], identityPath: (workflowSignal: WorkflowSignal) => string[]): string[] {
  if (!controlled.length) return reported.flatMap(item => [item.workflow, ...identityPath(item)]);
  return controlled.flatMap(({ item, paths }) => [...paths.map(path => `contents.write ${item.repository}@${item.branch}:${path}`),
    item.workflow, ...identityPath(item)]);
}

function executionStatus({ disabled, inert, controlled }: ExecutionPaths): PreflightCheck['status'] {
  if (disabled || inert) return 'clear';
  return controlled.length ? 'finding' : 'unknown';
}

function executionSummary({ disabled, inert, controlled, risky }: ExecutionPaths): string {
  if (disabled) return 'Actions is disabled in every inspected repository.';
  if (inert) return 'No recognized execution path: every agent-writable file is inert documentation or static content that no inspected workflow references.';
  if (controlled.length) return controlSummary(controlled);
  if (risky.length) return 'Privileged workflows exist alongside agent repository writes. Execution of agent-controlled content and independent protections need verification.';
  return 'Repository writes may affect executable CI inputs; absence of a recognized workflow pattern does not establish safety.';
}

function controlSummary(controlled: ControlledWorkflow[]): string {
  const requested = new Set(controlled.flatMap(({ item }) => item.identities.flatMap(reference => reference.identity
    ? [reference.identity] : reference.staticKey ? [`a long-lived ${reference.provider} key from ${reference.staticKey}`] : [])));
  if (requested.size) return `Potential escalation: a privileged workflow job runs an agent-writable file and requests ${[...requested].join(', ')}. Triggers and protections still need verification.`;
  return 'Potential escalation: a workflow references an agent-writable script and privileged credentials or OIDC. Triggers and protections still need verification.';
}

function executionLimits({ inert, fixedContent, blockers }: ExecutionPaths, status: PreflightCheck['status'], identityLimits: string[]): string[] {
  const limits = ['Trigger filters, workflow expressions, script contents, environment approvals and custom OIDC subject claims are not fully resolved.'];
  if (inert) limits.push('Clear covers execution of agent-writable files by inspected workflows. It does not cover data read by scripts, publication of written content, workflows on other branches or later workflow changes.');
  if (fixedContent) limits.push('Fixed content grants do not establish arbitrary script control; allowed content has not been analyzed.');
  if (status === 'unknown' || status === 'finding') limits.push(...blockers);
  return [...new Set([...limits, ...identityLimits])];
}
