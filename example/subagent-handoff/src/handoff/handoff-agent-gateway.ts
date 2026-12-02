import { admitToolSession, createToolSession, narrowGrant, preflightTools,
  type ToolDefinition, type ToolGrant } from '@intelligent-iterations/ii-agent-runtime/runtime';
import { openWorkerGateway } from '@intelligent-iterations/ii-agent-runtime/tools';
import type { ModelSession } from '../agents/handoff-model-session.js';

export function narrowCoderGrants(grants: readonly ToolGrant[], grantedFiles: readonly string[]): ToolGrant[] {
  return grants.flatMap(grant => {
    if (grant.tool !== 'write-file') return [grant];
    const path = grant.resources.path!.filter(value => grantedFiles.includes(String(value)));
    return path.length ? [narrowGrant(grant, { resources: { project: grant.resources.project!, path } })] : [];
  });
}

/** Open an agent's gateway with just the grants selected for this stage. */
export async function openAgentGateway(options: {
  subject: string;
  tools: ReadonlyMap<string, ToolDefinition>;
  grants: readonly ToolGrant[];
  inputDigest: string;
  deadlineMs: number;
  signal: AbortSignal;
  handle: string;
  openModel: () => ModelSession;
}) {
  const { subject, tools, grants, inputDigest, deadlineMs, signal, handle } = options;
  const session = createToolSession({ subject, tools: [...tools.values()], grants,
    context: { executionId: `subagent-handoff-${subject}`, attemptId: '1', inputDigest, deadlineMs, signal },
    resolveCredential: async () => ({ values: { handle }, expiresAt: deadlineMs }) });
  // Local tools have no provider inspector. The gateway still enforces the grants.
  const report = await preflightTools(session, { inspectors: [], signal });
  admitToolSession(session, report, []);
  const gateway = await openWorkerGateway({ address: '127.0.0.1', grants: [], tools: session, model: options.openModel(), signal });
  return { report, gateway };
}
