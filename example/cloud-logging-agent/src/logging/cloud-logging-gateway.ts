import { admitToolSession, createGrant, createToolSession, preflightTools, type ToolCredential, type ToolOperation } from '@intelligent-iterations/ii-agent-runtime/runtime';
import { openWorkerGateway } from '@intelligent-iterations/ii-agent-runtime/tools';
import { gcpCredentials } from './google-credentials.js';
import { credentialFailureLine, loggingFailureLine } from './host-diagnostics.js';
import { cloudLoggingOperation, cloudLoggingTool } from './cloud-logging-read.js';
import { CLOUD_LOGGING_AGENT_SUBJECT } from './cloud-logging-tool.js';
import { cloudLoggingRuntime, type CloudLoggingScope } from '../runtime.js';

/** Overrides for Google Cloud Logging access on the trusted host. */
export interface CloudLoggingAccess {
  fetch?: typeof fetch;
  resolveCredential?: () => Promise<ToolCredential>;
}

type CloudLoggingGatewayOptions = CloudLoggingScope & CloudLoggingAccess & {
  address: string;
  signal: AbortSignal;
  deadlineMs: number;
  resolveCredential: () => Promise<ToolCredential>;
  model: { respond(modelRequest: unknown): Promise<Response> };
  hostLog?: (line: string) => void;
};

export function cloudLoggingAccess(access: CloudLoggingAccess = {}): Required<CloudLoggingAccess> {
  return {
    fetch: access.fetch ?? fetch,
    resolveCredential: access.resolveCredential ?? gcpCredentials(),
  };
}

/** The preflight report, the admitted session and each call with its verdict are recorded in the current run by the runtime. */
export async function startGateway(gatewayOptions: CloudLoggingGatewayOptions) {
  const { address, signal, model } = gatewayOptions;
  const session = loggingSession(gatewayOptions);
  // Cloud Logging has no preflight inspector. Coverage stays unknown and the gateway enforces the grant.
  const report = await preflightTools(session, { inspectors: [], signal });
  admitToolSession(session, report, []);
  const gateway = await openWorkerGateway({ address, grants: [], tools: session, model, signal });
  return { ...gateway, report };
}

function loggingSession(gatewayOptions: CloudLoggingGatewayOptions) {
  const { name, tools: { cloudLoggingErrors: logging } } = cloudLoggingRuntime({
    project: gatewayOptions.project, resourceType: gatewayOptions.resourceType, resource: gatewayOptions.resource, logView: gatewayOptions.logView,
  });
  const adapter = { ...logging, fetch: gatewayOptions.fetch };
  const report = gatewayOptions.hostLog ?? ((line: string) => { process.stderr.write(`${line}\n`); });
  const tool = cloudLoggingTool(adapter, reportedOperation(cloudLoggingOperation(adapter), report));
  const grant = createGrant({
    subject: CLOUD_LOGGING_AGENT_SUBJECT,
    tool,
    resources: { project: [logging.project], resource: [logging.resource] },
  });
  return createToolSession({
    subject: grant.subject,
    tools: [tool],
    grants: [grant],
    context: { executionId: name, attemptId: '1', inputDigest: 'cloud-logging-query', deadlineMs: gatewayOptions.deadlineMs, signal: gatewayOptions.signal },
    resolveCredential: () => reportError(() => gatewayOptions.resolveCredential(), error => report(credentialFailureLine(error))),
  });
}

function reportedOperation(operation: ToolOperation, report: (line: string) => void): ToolOperation {
  return { ...operation, execute: (input, credential, context) =>
    reportError(() => operation.execute(input, credential, context), error => report(loggingFailureLine(error))) };
}

async function reportError<Result>(operation: () => Result | Promise<Result>, report: (error: unknown) => void): Promise<Result> {
  try {
    return await operation();
  } catch (error) {
    report(error);
    throw error;
  }
}

export type CloudLoggingGateway = Awaited<ReturnType<typeof startGateway>>;
export type CloudLoggingGatewayBinding = Pick<CloudLoggingGatewayOptions, 'address' | 'deadlineMs' | 'model'>;

export const disabledModel = {
  respond: async (_input: unknown): Promise<Response> => new Response('Model disabled', { status: 403 }),
};
