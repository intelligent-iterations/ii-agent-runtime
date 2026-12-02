import { admitToolSession, createToolSession, preflightTools, withRunTelemetry, type PreflightCheck, type PreflightReport } from '@intelligent-iterations/ii-agent-runtime/runtime';
import { gcpPermissionPreflight, githubPermissionPreflight,
  type GitHubEvidenceCollector, type WorkflowIdentityAssessors } from '@intelligent-iterations/ii-agent-runtime/tools';
import { writablePaths, writeTools, type AgentGrants } from '../grants/agent-grants.js';
import { ConfigurationError } from '../configuration-error.js';
import { defineDeploymentBoundaryRuntime } from '../runtime.js';

/** Workflow files the runtime received for one repository branch. */
export interface InspectedWorkflows {
  repository: string;
  branch: string;
  /** A file: URL for a local directory, or the GitHub API commit URL the files were read at. */
  source: string;
  workflows: string[];
}
export interface BoundaryResult {
  subject: string;
  /** repository@branch:path for every repository file the agent may write. */
  writable: string[];
  /** Workflow evidence that was read. Empty when it could not be read. */
  inspected: InspectedWorkflows[];
  report: PreflightReport;
  execution: PreflightCheck;
  answer: 'yes' | 'no' | 'unknown';
  admission: 'admitted' | 'blocked';
}

export interface BoundaryPreflightOptions {
  agent: AgentGrants;
  workflows: GitHubEvidenceCollector;
  /** Cloud adapters by provider, for example `{ gcp: gcpServiceAccounts(tokenFile) }`. */
  workflowIdentity?: WorkflowIdentityAssessors;
  signal?: AbortSignal;
  telemetryFile?: string;
}

/** Runs preflight using evidence collectors and the supplied agent grants. */
export async function checkBoundary(preflightOptions: BoundaryPreflightOptions): Promise<BoundaryResult> {
  const runtime = defineDeploymentBoundaryRuntime(preflightOptions.agent, preflightOptions.telemetryFile);
  return withRunTelemetry(runtime.telemetry, { runtime: runtime.executionId, signal: preflightOptions.signal }, async telemetry => {
    const boundaryResult = await inspectBoundary(preflightOptions, runtime);
    if (preflightOptions.signal?.aborted) telemetry.setStatus('cancelled');
    else if (boundaryResult.admission === 'blocked') telemetry.setStatus('denied');
    return boundaryResult;
  });
}

async function inspectBoundary(preflightOptions: BoundaryPreflightOptions, runtime: ReturnType<typeof defineDeploymentBoundaryRuntime>): Promise<BoundaryResult> {
  const { agent } = preflightOptions;
  if (!writeTools(agent).length) throw new ConfigurationError('The grants define no GitHub contents.write tool to check');
  const inspected: InspectedWorkflows[] = [];
  const workflows: GitHubEvidenceCollector = async (repository, branch, signal) => {
    const evidence = await preflightOptions.workflows(repository, branch, signal);
    inspected.push({ repository, branch, source: evidence.source, workflows: evidence.workflows.map(workflow => workflow.path) });
    return evidence;
  };
  const signal = preflightOptions.signal ?? AbortSignal.timeout(runtime.timeoutMs);
  const session = boundarySession(runtime, signal);
  const inspectors = {
    github: githubPermissionPreflight(workflows, preflightOptions.workflowIdentity ? { workflowIdentity: preflightOptions.workflowIdentity } : {}),
    gcp: gcpPermissionPreflight(),
  };
  const report = await preflightTools(session, { signal, timeoutMs: runtime.timeoutMs, inspectors: runtime.inspectors.map(provider => inspectors[provider]) });
  const execution = report.checks.find(check => check.id === runtime.resultCheck)!;

  const admission = boundaryAdmission(session, report);
  const answer = execution.status === 'finding' ? 'yes' : execution.status === 'unknown' ? 'unknown' : 'no';
  return { subject: runtime.subject, writable: writablePaths(agent), inspected, report, execution, answer, admission };
}

function boundaryAdmission(session: Parameters<typeof admitToolSession>[0], report: Parameters<typeof admitToolSession>[1]): BoundaryResult['admission'] {
  try {
    admitToolSession(session, report);
    return 'admitted';
  } catch {
    return 'blocked';
  }
}

function boundarySession(runtime: ReturnType<typeof defineDeploymentBoundaryRuntime>, signal: AbortSignal) {
  const { subject, tools, grants, executionId, attemptId, inputDigest, timeoutMs } = runtime;
  return createToolSession({ subject, tools, grants,
    context: { executionId, attemptId, inputDigest, deadlineMs: Date.now() + timeoutMs, signal },
    resolveCredential: async () => { throw Error('The boundary checker never resolves agent credentials'); } });
}

/** A repository branch without workflow files would make every grant look clear: refuse to answer instead. */
export function requireWorkflowFiles(boundaryResult: BoundaryResult, grantsFile: string): void {
  const empty = boundaryResult.inspected.find(item => !item.workflows.length);
  if (empty) throw new ConfigurationError(`No workflow files (.yml/.yaml) in .github/workflows of ${empty.repository}@${empty.branch} on GitHub, ` +
    `so there is nothing to check. Check repository and branch in ${grantsFile}.`);
}
