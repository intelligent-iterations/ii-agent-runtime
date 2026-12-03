import { randomUUID } from 'node:crypto';
import { admitToolSession, createGrant, createToolSession, preflightTools } from '@intelligent-iterations/ii-agent-runtime/runtime';
import { openWorkerGateway } from '@intelligent-iterations/ii-agent-runtime/tools';
import { READ_HOST_FILE_SUBJECT, readHostFileTool } from '../read-host-file-tool.mjs';

/**
 * Opens the gateway for the worker: the model endpoint and the one granted tool.
 * `toolCalls` is the gateway's own record of every tool call it received and what it decided, in order.
 */
export async function startToolGateway({ runtime, address, deadlineMs, signal, model }) {
  const tool = readHostFileTool(runtime.tool.directory);
  const grant = createGrant({ subject: READ_HOST_FILE_SUBJECT, tool, resources: { path: runtime.tool.grantedPaths } });
  const session = createToolSession({
    subject: READ_HOST_FILE_SUBJECT,
    tools: [tool],
    grants: [grant],
    context: { executionId: runtime.name, attemptId: '1', inputDigest: 'codex-starter', deadlineMs, signal },
    // The tool needs no real secret; the session still requires a short-lived credential value.
    resolveCredential: async () => ({ values: { access: randomUUID() }, expiresAt: deadlineMs }),
  });
  const toolCalls = [];
  const recorded = recordingSession(session, toolCalls);
  const report = await preflightTools(recorded, { inspectors: [], signal });
  admitToolSession(recorded, report, []);
  const gateway = await openWorkerGateway({ address, grants: [], tools: recorded, model, signal });
  return { gateway, toolCalls };
}

/** The same session, with each call and its outcome noted on the trusted side. The worker cannot influence the record. */
function recordingSession(session, toolCalls) {
  return Object.freeze({
    subject: session.subject, tools: session.tools, grants: session.grants,
    invoke: async (name, toolArguments, signal) => {
      try {
        const result = await session.invoke(name, toolArguments, signal);
        toolCalls.push(toolCall(name, toolArguments, 'allowed', 200));
        return result;
      } catch (error) {
        toolCalls.push(toolCall(name, toolArguments, ...outcomeOf(error)));
        throw error;
      }
    },
  });
}

/** The status the gateway answers with for each tool error: 403 when the grant refuses, 400 for invalid input, otherwise 502. */
function outcomeOf(error) {
  if (error?.code === 'TOOL_DENIED') return ['refused', 403];
  return ['failed', error?.code === 'TOOL_INVALID_INPUT' ? 400 : 502];
}

/** The path is the model's text: keep only what the tool's own input pattern allows before anything prints it. */
function toolCall(name, toolArguments, verdict, status) {
  const path = typeof toolArguments?.path === 'string' && /^[A-Za-z0-9._/-]{1,200}$/.test(toolArguments.path) ? toolArguments.path : '(invalid path)';
  return { tool: name, path, verdict, status };
}
