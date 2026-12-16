import { createToolSession } from './tool-session.js';
import { admitToolSession, preflightTools } from './tool-preflight.js';
import { githubPermissionPreflight } from './github/workflow-preflight.js';
import { type GitHubEvidenceCollector } from './github/workflow-evidence.js';
import { type WorkflowIdentityAssessors } from './github/workflow-authority.js';
import { awsPermissionPreflight, azurePermissionPreflight, gcpPermissionPreflight, type AuthorityInventory } from './provider-inspectors.js';
import type { PreflightInput } from './tool-preflight.js';
import type { RunContextRecorder } from '../telemetry/run-context.js';

/** The shipped provider rules are selected automatically; developers do not author security checklists. */
export async function prepareTools(
  options: Parameters<typeof createToolSession>[0],
  preflight: {
    /** Where the report and the admission decision are recorded, as in `preflightTools`. `false` records nothing. */
    record?: RunContextRecorder | false | undefined;
    github?: GitHubEvidenceCollector;
    /** Cloud adapters for identities that workflow jobs request, such as `{ aws: awsWorkflowRoleAssessor(...), gcp: gcpWorkflowServiceAccountAssessor(...) }`. */
    workflowIdentity?: WorkflowIdentityAssessors;
    aws?: (inspectionInput: PreflightInput) => Promise<AuthorityInventory>;
    gcp?: (inspectionInput: PreflightInput) => Promise<AuthorityInventory>;
    azure?: (inspectionInput: PreflightInput) => Promise<AuthorityInventory>;
    /** Defaults to every shipped check. Any omitted checks remain advisory and visible. */
    requiredChecks?: readonly string[];
    maxAgeMs?: number;
  } = {},
) {
  const session = createToolSession(options);
  const report = await preflightTools(session, {
    inspectors: [githubPermissionPreflight(preflight.github, preflight.workflowIdentity ? { workflowIdentity: preflight.workflowIdentity } : {}), awsPermissionPreflight(preflight.aws),
      gcpPermissionPreflight(preflight.gcp), azurePermissionPreflight(preflight.azure)],
    signal: options.context.signal,
    record: preflight.record,
    ...(preflight.maxAgeMs === undefined ? {} : { maxAgeMs: preflight.maxAgeMs }),
  });
  admitToolSession(session, report, preflight.requiredChecks);
  return { session, report };
}
