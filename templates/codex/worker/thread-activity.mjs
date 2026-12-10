import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync } from 'node:fs';
import { join } from 'node:path';

const toolRequests = new Set(['function_call', 'custom_tool_call', 'tool_search_call', 'local_shell_call', 'web_search_call', 'image_generation_call', 'mcp_call']);
const toolResults = new Set(['function_call_output', 'custom_tool_call_output', 'tool_search_output', 'mcp_call_output']);
const kinds = new Set(['thread.discovered', 'thread.turn.started', 'thread.turn.completed', 'thread.turn.aborted',
  'thread.tool.started', 'thread.tool.result', 'thread.tool.completed', 'thread.tokens', 'thread.signal']);
const completedTools = new Set(['CommandExecution', 'DynamicToolCall', 'CollabAgentToolCall', 'McpToolCall',
  'FileChange', 'WebSearch', 'ImageGeneration', 'ImageView']);
const usageKeys = ['input_tokens', 'cached_input_tokens', 'output_tokens', 'reasoning_output_tokens', 'total_tokens'];
const maxFiles = 128;
const maxDirectories = 256;
const maxFileBytes = 12 * 1024 * 1024;
const maxTotalBytes = 40 * 1024 * 1024;
const maxEvents = 1800;

const safeName = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/.test(value) &&
  !/\bsk-[A-Za-z0-9_-]{8,}/i.test(value) ? value : undefined;
const safeTime = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value) &&
  Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : undefined;

function safeTokenUsage(value) {
  const counters = Object.fromEntries(usageKeys.flatMap(key =>
    Number.isSafeInteger(value?.[key]) && value[key] >= 0 ? [[key, value[key]]] : []));
  return Object.keys(counters).length ? counters : undefined;
}

export function publicThreadEvent(value) {
  const type = value?.type;
  const threadId = safeName(value?.threadId);
  if (!kinds.has(type) || !threadId) return undefined;
  return {
    type, threadId, parentThreadId: safeName(value.parentThreadId),
    role: safeName(value.role), model: safeName(value.model), tool: safeName(value.tool),
    agentPath: typeof value.agentPath === 'string' ? safeName(value.agentPath.replace(/^\//, '')) : undefined,
    callId: safeName(value.callId), eventName: safeName(value.eventName), observedAt: safeTime(value.observedAt),
    status: safeName(value.status), server: safeName(value.server),
    exitCode: Number.isSafeInteger(value.exitCode) ? value.exitCode : undefined,
    usage: safeTokenUsage(value.usage),
    depth: Number.isSafeInteger(value.depth) && value.depth >= 0 && value.depth <= 128 ? value.depth : undefined,
  };
}

/** Reads only Codex's private, per-worker session directory. Raw rollout lines stay in the worker. */
export function collectThreadActivity(home, rootThreadId) {
  const sessions = { files: [], directories: 0, bytes: 0, partial: !rootThreadId };
  discover(join(home, 'sessions'), sessions);
  const events = [];
  for (const file of sessions.files) {
    if (events.length >= maxEvents) { sessions.partial = true; break; }
    try {
      const parsed = readSessionEvents(file, rootThreadId, sessions);
      for (const entry of parsed) {
        if (events.length >= maxEvents) { sessions.partial = true; break; }
        events.push(entry);
      }
    } catch {
      sessions.partial = true;
    }
  }
  return { events, partial: sessions.partial };
}

function discover(directory, state) {
  if (++state.directories > maxDirectories) { state.partial = true; return; }
  let entries;
  try {
    if (!lstatSync(directory).isDirectory()) { state.partial = true; return; }
    entries = readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if (error?.code !== 'ENOENT') state.partial = true;
    return;
  }
  for (const entry of entries) {
    if (state.files.length >= maxFiles || state.directories >= maxDirectories) { state.partial = true; return; }
    const path = join(directory, entry.name);
    if (entry.isDirectory()) discover(path, state);
    else if (entry.isFile() && /^rollout-.*\.jsonl$/.test(entry.name)) state.files.push(path);
  }
}

function readRollout(path, state) {
  const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(file);
    if (!info.isFile() || info.size > maxFileBytes || state.bytes + info.size > maxTotalBytes) {
      state.partial = true;
      return undefined;
    }
    const bytes = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(file, bytes, offset, bytes.length - offset);
      if (!count) { state.partial = true; break; }
      offset += count;
    }
    state.bytes += offset;
    return bytes.subarray(0, offset).toString('utf8');
  } finally {
    closeSync(file);
  }
}

function readSessionEvents(path, rootThreadId, state) {
  const rollout = readRollout(path, state);
  if (rollout === undefined) return [];
  const lines = rollout.split('\n');
  const meta = readLine(lines[0], state);
  if (meta?.type !== 'session_meta') { state.partial = true; return []; }
  const threadId = safeName(meta.payload?.id);
  if (!threadId) { state.partial = true; return []; }
  const root = threadId === rootThreadId;
  const spawn = meta.payload?.source?.subagent?.thread_spawn;
  const parentThreadId = safeName(spawn?.parent_thread_id);
  const thread = { threadId, parentThreadId };
  const discovered = publicThreadEvent({ ...thread, type: 'thread.discovered', observedAt: meta.timestamp ?? meta.payload?.timestamp,
    role: spawn?.agent_role ?? meta.payload?.agent_role, depth: spawn?.depth, agentPath: spawn?.agent_path ?? meta.payload?.agent_path });
  const events = root ? [] : [discovered];
  for (const line of lines.slice(1)) {
    const row = readLine(line, state);
    const event = projectRow(thread, row);
    if (!event || (root && !event.type.startsWith('thread.tool.'))) continue;
    if (events.length >= maxEvents) { state.partial = true; break; }
    events.push(event);
  }
  return events;
}

function readLine(line, state) {
  if (!line?.trim()) return undefined;
  try { return JSON.parse(line); } catch { state.partial = true; return undefined; }
}

function projectRow(thread, row) {
  const payload = row?.payload;
  if (!payload || !row.timestamp) return undefined;
  const fields = { ...thread, observedAt: row.timestamp };
  if (row.type === 'turn_context') return publicThreadEvent({ ...fields, type: 'thread.signal', eventName: 'turn.context', model: payload.model });
  if (row.type === 'response_item') {
    if (toolRequests.has(payload.type)) return publicThreadEvent({
      ...fields, type: 'thread.tool.started', tool: payload.name ?? payload.type,
      server: payload.namespace, callId: payload.call_id ?? payload.id,
    });
    if (toolResults.has(payload.type)) return publicThreadEvent({
      ...fields, type: 'thread.tool.result', callId: payload.call_id ?? payload.id, eventName: payload.type,
    });
    return publicThreadEvent({ ...fields, type: 'thread.signal', eventName: payload.type });
  }
  if (row.type !== 'event_msg') return undefined;
  if (payload.type === 'item_completed' && completedTools.has(payload.item?.type)) {
    const item = payload.item;
    return publicThreadEvent({ ...fields, type: 'thread.tool.completed', callId: item.id,
      tool: item.tool ?? item.type, server: item.server, status: item.status, exitCode: item.exit_code ?? item.exitCode });
  }
  if (['mcp_tool_call_end', 'web_search_end', 'image_generation_end', 'patch_apply_end'].includes(payload.type)) {
    return publicThreadEvent({ ...fields, type: 'thread.tool.completed', callId: payload.call_id,
      tool: payload.invocation?.tool ?? payload.type, server: payload.invocation?.server, status: payload.status });
  }
  const turn = { task_started: 'thread.turn.started', task_complete: 'thread.turn.completed',
    turn_started: 'thread.turn.started', turn_complete: 'thread.turn.completed', turn_aborted: 'thread.turn.aborted' };
  if (payload.type === 'token_count' && payload.info?.total_token_usage) return publicThreadEvent({
    ...fields, type: 'thread.tokens', usage: payload.info.total_token_usage,
  });
  return publicThreadEvent({ ...fields, type: Object.hasOwn(turn, payload.type) ? turn[payload.type] : 'thread.signal', eventName: payload.type });
}
