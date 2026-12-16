import { randomUUID } from 'node:crypto';
import { admitToolSession, createGrant, createToolSession, preflightTools } from '@intelligent-iterations/ii-agent-runtime/runtime';
import { openWorkerGateway } from '@intelligent-iterations/ii-agent-runtime/tools';
import { READ_HOST_FILE_SUBJECT, hostFilesInspector, readHostFileTool } from '../read-host-file-tool.mjs';

/**
 * Opens the gateway for the worker: the model endpoint and the one granted tool.
 * `toolCalls` is the gateway's own record of every tool call it received and what it decided, in order.
 */
export async function startToolGateway({ runtime, address, deadlineMs, signal, model, history = false }) {
  const { directory, grantedPaths } = runtime.tool;
  const tools = grantedPaths.length ? [readHostFileTool(directory)] : [];
  const grants = tools.map(tool => createGrant({ subject: READ_HOST_FILE_SUBJECT, tool, resources: { path: grantedPaths } }));
  const session = createToolSession({
    subject: READ_HOST_FILE_SUBJECT,
    tools,
    grants,
    context: { executionId: history ? history.runId : runtime.name, attemptId: '1', inputDigest: 'codex-starter', deadlineMs, signal },
    // The tool needs no real secret; the session still requires a short-lived credential value.
    resolveCredential: async () => ({ values: { access: randomUUID() }, expiresAt: deadlineMs }),
  });
  const toolCalls = [];
  let gateway;
  const listed = listingSession(session, toolCalls, () => gateway?.token);
  // The inspector checks what the grant reaches, and admission requires every check it returns.
  // `record` puts the report, the admission decision and every call in this run's journal, where the console reads them.
  const report = await preflightTools(listed, { record: history, inspectors: [hostFilesInspector(directory)], signal });
  admitToolSession(listed, report);
  gateway = await openWorkerGateway({ address, grants: [], tools: listed, model, signal, record: history });
  return { gateway, toolCalls };
}

/** Lists each call and its policy decision, to print after the run. */
function listingSession(session, toolCalls, getGatewayToken) {
  return Object.freeze({
    subject: session.subject, tools: session.tools, grants: session.grants,
    invoke: async (name, toolArguments, signal) => {
      const target = toolTarget(name, toolArguments?.path, getGatewayToken());
      try {
        const result = await session.invoke(name, toolArguments, signal);
        toolCalls.push({ ...target, verdict: 'allowed', status: 200 });
        return result;
      } catch (error) {
        toolCalls.push({ ...target, ...decisionForError(error) });
        throw error;
      }
    },
  });
}

/** The status the gateway answers with for each tool error: 403 when the grant refuses, 400 for invalid input, otherwise 502. */
function decisionForError(error) {
  if (error?.code === 'TOOL_DENIED') return { verdict: 'refused', status: 403 };
  return { verdict: 'failed', status: error?.code === 'TOOL_INVALID_INPUT' ? 400 : 502 };
}

/** The path is the model's text: keep only what the tool's own input pattern allows before anything prints it. */
function toolTarget(name, path, gatewayToken) {
  function canRecord(value, pattern) {
    return typeof value === 'string' && pattern.test(value) && !/\bsk-[A-Za-z0-9_-]{8,}/i.test(value) &&
      !(gatewayToken && value.includes(gatewayToken));
  }
  return {
    tool: canRecord(name, /^[A-Za-z0-9._-]{1,128}$/) ? name : '(invalid tool)',
    path: canRecord(path, /^[A-Za-z0-9._/-]{1,200}$/) ? path : '(invalid path)',
  };
}
