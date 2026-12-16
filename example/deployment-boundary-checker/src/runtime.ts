import { runTelemetry } from '@intelligent-iterations/ii-agent-runtime/runtime';
import type { AgentGrants } from './grants/agent-grants.js';

/** Where each check is recorded: a JSONL summary file, a run history directory the console reads, both or neither. */
export interface BoundaryTelemetry {
  file?: string | undefined;
  history?: string | undefined;
}

/** Inspect the write grants supplied by the caller using GitHub and GCP evidence. */
export function defineDeploymentBoundaryRuntime(agent: AgentGrants, telemetry: BoundaryTelemetry = {}) {
  return {
    telemetry: runTelemetry(telemetry),
    subject: agent.subject,
    tools: agent.tools,
    grants: agent.grants,
    timeoutMs: 120_000,
    executionId: 'deployment-boundary-check',
    attemptId: 'preflight',
    inputDigest: 'sha256:deployment-boundary-check',
    inspectors: ['github', 'gcp'] as const,
    resultCheck: 'github.workflow-execution',
  };
}
