import { admitToolSession, createToolSession, narrowGrant, preflightTools,
  type RunTelemetryObservation, type ToolDefinition, type ToolGrant } from '@intelligent-iterations/ii-agent-runtime/runtime';
import type { RunContextRecorder } from '@intelligent-iterations/ii-agent-runtime/telemetry';
import { openWorkerGateway } from '@intelligent-iterations/ii-agent-runtime/tools';
import type { ModelSession } from '../agents/handoff-model-session.js';

export function narrowCoderGrants(grants: readonly ToolGrant[], grantedFiles: readonly string[]): ToolGrant[] {
  return grants.flatMap(grant => {
    if (grant.tool !== 'write-file') return [grant];
    const path = grant.resources.path!.filter(value => grantedFiles.includes(String(value)));
    return path.length ? [narrowGrant(grant, { resources: { project: grant.resources.project!, path } })] : [];
  });
}

/**
 * Open an agent's gateway with just the grants selected for this stage. The runtime records the preflight report, the
 * admitted session and every tool call with the gateway's decision; `caller` holds the fields that label those calls.
 */
export async function openAgentGateway(options: {
  subject: string;
  tools: ReadonlyMap<string, ToolDefinition>;
  grants: readonly ToolGrant[];
  inputDigest: string;
  deadlineMs: number;
  signal: AbortSignal;
  handle: string;
  telemetry: RunTelemetryObservation;
  openModel: () => ModelSession;
}) {
  const { subject, tools, grants, inputDigest, deadlineMs, signal, handle, telemetry } = options;
  const session = createToolSession({ subject, tools: [...tools.values()], grants,
    context: { executionId: `subagent-handoff-${subject}`, attemptId: '1', inputDigest, deadlineMs, signal },
    resolveCredential: async () => ({ values: { handle }, expiresAt: deadlineMs }) });
  const caller: Record<string, string> = { agent: subject };
  // Two agents share this run, so each call also says whose it is.
  const record: RunContextRecorder = { record: (source, type, data) =>
    telemetry.record(source, type, type.startsWith('tool.') ? { ...caller, ...data } : data) };
  // Local tools have no provider inspector. The gateway still enforces the grants.
  const report = await preflightTools(session, { inspectors: [], signal });
  admitToolSession(session, report, []);
  const gateway = await openWorkerGateway({ address: '127.0.0.1', grants: [], tools: session, model: options.openModel(), signal, record });
  return { report, gateway, caller };
}

/** Tool arguments are the model's text: record a value only if it matches its input pattern and carries no key or gateway token. */
export function recordable(value: unknown, pattern: RegExp, gatewayToken?: string): string | undefined {
  return typeof value === 'string' && pattern.test(value) && !/\bsk-[A-Za-z0-9_-]{8,}/i.test(value) &&
    !(gatewayToken && value.includes(gatewayToken)) ? value : undefined;
}
