import { randomUUID } from 'node:crypto';
import { admitToolSession, createGrant, createToolSession, preflightTools } from '@intelligent-iterations/ii-agent-runtime/runtime';
import { openWorkerGateway } from '@intelligent-iterations/ii-agent-runtime/tools';
import { READ_HOST_FILE_SUBJECT, readHostFileTool } from '../read-host-file-tool.mjs';

/**
 * Opens the gateway for the worker: the model endpoint and the one granted tool.
 * `toolCalls` is the gateway's own record of every tool call it received and what it decided, in order.
 */
export async function startToolGateway({ runtime, address, deadlineMs, signal, model, history }) {
  const { directory, grantedPaths } = runtime.tool;
  const tools = grantedPaths.length ? [readHostFileTool(directory)] : [];
  const grants = tools.map(tool => createGrant({ subject: READ_HOST_FILE_SUBJECT, tool, resources: { path: grantedPaths } }));
  const session = createToolSession({
    subject: READ_HOST_FILE_SUBJECT,
    tools,
    grants,
    context: { executionId: history?.runId ?? runtime.name, attemptId: '1', inputDigest: 'codex-starter', deadlineMs, signal },
    // The tool needs no real secret; the session still requires a short-lived credential value.
    resolveCredential: async () => ({ values: { access: randomUUID() }, expiresAt: deadlineMs }),
  });
  const toolCalls = [];
  let gateway;
  const recorded = recordingSession(session, { toolCalls, history, getGatewayToken: () => gateway?.token });
  const report = await preflightTools(recorded, { inspectors: [], signal });
  admitToolSession(recorded, report, []);
  gateway = await openWorkerGateway({ address, grants: [], tools: recorded, model, signal });
  return { gateway, toolCalls };
}

/** Record each call and its policy decision at the trusted tool session. */
function recordingSession(session, { toolCalls, history, getGatewayToken }) {
  return Object.freeze({
    subject: session.subject, tools: session.tools, grants: session.grants,
    invoke: async (name, toolArguments, signal) => {
      const callId = history ? randomUUID() : undefined;
      const startedAtMs = performance.now();
      const target = toolTarget(name, toolArguments?.path, getGatewayToken());
      history?.record('gateway', 'tool.started', { callId, ...target });
      function finish(decision) {
        const call = { ...target, ...decision };
        toolCalls.push(call);
        history?.record('gateway', 'tool.completed', { ...call, callId, durationMs: Math.round(performance.now() - startedAtMs) });
      }
      try {
        const result = await session.invoke(name, toolArguments, signal);
        finish({ verdict: 'allowed', status: 200 });
        return result;
      } catch (error) {
        finish(decisionForError(error));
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
