import { randomUUID } from 'node:crypto';
import { admitToolSession, createGrant, createToolSession, preflightTools } from '@intelligent-iterations/ii-agent-runtime/runtime';
import { openWorkerGateway } from '@intelligent-iterations/ii-agent-runtime/tools';
import { READ_HOST_FILE_SUBJECT, hostFilesInspector, readHostFileTool } from './read-host-file-tool.js';
import type { QuickstartRuntime } from './runtime.js';

interface ToolGatewayOptions {
  runtime: QuickstartRuntime;
  address: string;
  deadlineMs: number;
  signal: AbortSignal;
}

/** No model is connected: the gateway answers model requests with 403. */
const disabledModel = {
  respond: async (_input: unknown): Promise<Response> => new Response('Model disabled', { status: 403 }),
};

/** Preflight, admission and every call with the gateway's decision are recorded in the current run by the runtime itself. */
export async function startToolGateway({ runtime, address, deadlineMs, signal }: ToolGatewayOptions) {
  const tool = readHostFileTool(runtime.tool.directory);
  const grant = createGrant({ subject: READ_HOST_FILE_SUBJECT, tool, resources: { path: runtime.tool.grantedPaths } });
  const session = createToolSession({
    subject: READ_HOST_FILE_SUBJECT,
    tools: [tool],
    grants: [grant],
    context: { executionId: runtime.name, attemptId: '1', inputDigest: 'quickstart', deadlineMs, signal },
    // The tool needs no real secret; the session still requires a short-lived credential value.
    resolveCredential: async () => ({ values: { access: randomUUID() }, expiresAt: deadlineMs }),
  });
  // The inspector checks what the grant reaches, and admission requires every check it returns.
  const report = await preflightTools(session, { inspectors: [hostFilesInspector(runtime.tool.directory)], signal });
  admitToolSession(session, report);
  return openWorkerGateway({ address, grants: [], tools: session, model: disabledModel, signal });
}

export type ToolGateway = Awaited<ReturnType<typeof startToolGateway>>;
