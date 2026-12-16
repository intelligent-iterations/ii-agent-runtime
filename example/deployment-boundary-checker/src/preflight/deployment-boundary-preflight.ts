import { admitToolSession, createToolSession, preflightTools, withRunTelemetry, type PreflightCheck, type PreflightReport,
  type RunTelemetryObservation } from '@intelligent-iterations/ii-agent-runtime/runtime';
import { gcpPermissionPreflight, githubPermissionPreflight, type GitHubEvidenceCollector,
  type WorkflowIdentityAssessor, type WorkflowIdentityAssessors } from '@intelligent-iterations/ii-agent-runtime/tools';
import { writablePaths, writeTools, type AgentGrants } from '../grants/agent-grants.js';
import { ConfigurationError } from '../configuration-error.js';
import { defineDeploymentBoundaryRuntime, type BoundaryTelemetry } from '../runtime.js';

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
  /** Where the check is recorded. With a `history` directory it gets a run journal the console shows. Left out, nothing is recorded. */
  telemetry?: BoundaryTelemetry;
}
type BoundaryRuntime = ReturnType<typeof defineDeploymentBoundaryRuntime>;

/** Runs preflight using evidence collectors and the supplied agent grants. */
export async function checkBoundary(preflightOptions: BoundaryPreflightOptions): Promise<BoundaryResult> {
  const runtime = defineDeploymentBoundaryRuntime(preflightOptions.agent, preflightOptions.telemetry);
  // A preflight-only run: no agent harness and no worker, so the journal names neither.
  const context = { runtime: runtime.executionId, signal: preflightOptions.signal, configuration: runtimeConfiguration(runtime) };
  return withRunTelemetry(runtime.telemetry, context, async telemetry => {
    const boundaryResult = await inspectBoundary(preflightOptions, runtime, telemetry);
    if (preflightOptions.signal?.aborted) telemetry.setStatus('cancelled');
    else if (boundaryResult.admission === 'blocked') telemetry.setStatus('denied');
    return boundaryResult;
  });
}

/** The runtime definition the run journal keeps as its configuration digest: everything but where the run is recorded. */
function runtimeConfiguration({ telemetry: _destinations, ...definition }: BoundaryRuntime) {
  return definition;
}

async function inspectBoundary(preflightOptions: BoundaryPreflightOptions, runtime: BoundaryRuntime,
  telemetry: RunTelemetryObservation): Promise<BoundaryResult> {
  const { agent } = preflightOptions;
  if (!writeTools(agent).length) throw new ConfigurationError('The grants define no GitHub contents.write tool to check');
  const inspected: InspectedWorkflows[] = [];
  const span = evidenceSpans(telemetry);
  const workflows: GitHubEvidenceCollector = async (repository, branch, signal) => {
    // Whether Actions is enabled is left out: local files and readers without admin access only assume it.
    const evidence = await span('github.workflows', { repository, branch }, () => preflightOptions.workflows(repository, branch, signal),
      read => ({ source: read.source, workflows: read.workflows.length, complete: read.complete }));
    inspected.push({ repository, branch, source: evidence.source, workflows: evidence.workflows.map(workflow => workflow.path) });
    return evidence;
  };
  const signal = preflightOptions.signal ?? AbortSignal.timeout(runtime.timeoutMs);
  const session = boundarySession(runtime, signal);
  const workflowIdentity = preflightOptions.workflowIdentity && observedIdentities(preflightOptions.workflowIdentity, span);
  const inspectors = {
    github: githubPermissionPreflight(workflows, workflowIdentity ? { workflowIdentity } : {}),
    gcp: gcpPermissionPreflight(),
  };
  // The run's journal receives the report and then, from admitToolSession, the admitted session or the refusal.
  const report = await preflightTools(session, { record: telemetry, signal, timeoutMs: runtime.timeoutMs, inspectors: runtime.inspectors.map(provider => inspectors[provider]) });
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

type EvidenceSpan = <Evidence>(type: string, target: Record<string, string>, read: () => Promise<Evidence>,
  found: (evidence: Evidence) => Record<string, unknown>) => Promise<Evidence>;
/**
 * Each evidence read is a span on the run's timeline: `<type>.started` with what it reads, then `<type>.completed` with
 * counts and references to what it found, or `<type>.failed`. Never file contents, tokens or policy documents.
 */
function evidenceSpans(telemetry: RunTelemetryObservation): EvidenceSpan {
  let reads = 0;
  return async (type, target, read, found) => {
    const started = { id: `read-${++reads}`, ...target };
    telemetry.record('evidence', `${type}.started`, started);
    try {
      const evidence = await read();
      telemetry.record('evidence', `${type}.completed`, { ...started, ...found(evidence) });
      return evidence;
    } catch (error) {
      telemetry.record('evidence', `${type}.failed`, started);
      throw error;
    }
  };
}

/** The cloud adapters, each assessment recorded as a span: the identity a deploy job requests and whether its trust admits the job. */
function observedIdentities(assessors: WorkflowIdentityAssessors, span: EvidenceSpan): WorkflowIdentityAssessors {
  const observed = (assess: WorkflowIdentityAssessor): WorkflowIdentityAssessor => (request, signal) =>
    span(`${request.provider}.identity`, { provider: request.provider, identity: request.identity, workflow: request.workflow },
      () => assess(request, signal), assessment => ({ trust: assessment.trust,
        potentialAuthority: assessment.potentialAuthority.length, declaredAuthority: assessment.declaredAuthority.length }));
  if (typeof assessors === 'function') return observed(assessors);
  return Object.fromEntries(Object.entries(assessors).map(([provider, assess]) => [provider, assess && observed(assess)]));
}

function boundarySession(runtime: BoundaryRuntime, signal: AbortSignal) {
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
