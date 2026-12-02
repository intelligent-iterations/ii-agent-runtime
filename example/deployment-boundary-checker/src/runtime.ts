import { telemetryToFile } from '@intelligent-iterations/ii-agent-runtime/runtime';
import type { AgentGrants } from './grants/agent-grants.js';

/** Inspect the write grants supplied by the caller using GitHub and GCP evidence. */
export function defineDeploymentBoundaryRuntime(agent: AgentGrants, telemetryFile?: string) {
  return {
    telemetry: telemetryToFile(telemetryFile),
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
