import { publicThreadEvent } from './thread-activity.mjs';

const kinds = new Set(['command_execution', 'mcp_tool_call', 'dynamic_tool_call', 'collab_tool_call',
  'file_change', 'web_search', 'todo_list', 'agent_message', 'reasoning', 'error']);
const actions = new Set(['item.started', 'item.updated', 'item.completed', 'thread.started', 'turn.started', 'turn.completed', 'turn.failed', 'error']);
const maxEvents = 1500;
const maxActivityBytes = 480_000;
const maxLine = 1_048_576;

function identifier(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/.test(value) ||
      /\bsk-[A-Za-z0-9_-]{8,}/i.test(value)) return undefined;
  return value;
}

function states(values) {
  return Object.entries(values ?? {}).slice(0, 32).flatMap(([id, item]) => {
    const child = identifier(id);
    const status = identifier(item?.status);
    return child && status ? [[child, status]] : [];
  });
}

function normalize(event) {
  const type = event?.type;
  if (!actions.has(type)) return undefined;
  if (!type.startsWith('item.')) {
    return { type, threadId: identifier(event.thread_id), ...(type === 'turn.completed' ? { usage: tokenUsage(event.usage) } : {}) };
  }
  const item = event.item;
  if (!kinds.has(item?.type)) return undefined;
  return {
    type, kind: item.type, id: identifier(item.id), status: identifier(item.status),
    tool: identifier(item.tool), server: identifier(item.server), sender: identifier(item.sender_thread_id),
    receivers: Array.isArray(item.receiver_thread_ids) ? item.receiver_thread_ids.slice(0, 32).map(identifier).filter(Boolean) : [],
    states: states(item.agents_states), exitCode: Number.isSafeInteger(item.exit_code) ? item.exit_code : undefined,
  };
}
function tokenUsage(usage) {
  return Object.fromEntries(['input_tokens', 'cached_input_tokens', 'cache_write_input_tokens', 'output_tokens', 'reasoning_output_tokens']
    .flatMap(key => Number.isSafeInteger(usage?.[key]) && usage[key] >= 0 ? [[key, usage[key]]] : []));
}

function timestamp(value) {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) &&
      Number.isFinite(Date.parse(value))) return value;
  return undefined;
}

// The worker can forge its own output. Reapply the allowlist before persisting it on the host.
export function sanitizeActivity(activity) {
  const events = Array.isArray(activity?.events) ? activity.events : [];
  return {
    events: events.slice(0, maxEvents).flatMap(entry => {
      if (entry?.type?.startsWith?.('thread.')) {
        const threadEvent = publicThreadEvent(entry);
        if (threadEvent) return [threadEvent];
      }
      const event = normalize({
        type: entry?.type, thread_id: entry?.threadId, usage: entry?.usage,
        item: {
          type: entry?.kind, id: entry?.id, status: entry?.status, tool: entry?.tool, server: entry?.server,
          sender_thread_id: entry?.sender, receiver_thread_ids: entry?.receivers, exit_code: entry?.exitCode,
          agents_states: Object.fromEntries((Array.isArray(entry?.states) ? entry.states : []).slice(0, 32)
            .flatMap(pair => Array.isArray(pair) && pair.length === 2 && identifier(pair[0]) ? [[pair[0], { status: pair[1] }]] : [])),
        },
      });
      return event ? [{ ...event, observedAt: timestamp(entry.observedAt) }] : [];
    }),
    partial: !Array.isArray(activity?.events) || activity?.partial === true || events.length > maxEvents,
  };
}

export function mergeThreadActivity(parent, children) {
  const observed = new Set(children.events.filter(event => event.type === 'thread.discovered').map(event => event.threadId));
  const announced = parent.events.flatMap(event => event.kind === 'collab_tool_call' ? event.receivers : []);
  const events = [];
  let bytes = 0;
  let partial = parent.partial || children.partial || announced.some(id => !observed.has(id));
  for (const event of [...parent.events, ...children.events]) {
    bytes += Buffer.byteLength(JSON.stringify(event)) + 1;
    if (events.length >= maxEvents || bytes > maxActivityBytes) { partial = true; break; }
    events.push(event);
  }
  return { events, partial };
}

export function collectActivity() {
  const events = [];
  let message = '';
  let pending = '';
  let partial = false;
  let discardLine = false;
  let terminal = false;
  let bytes = 0;

  function consume(line) {
    if (!line.trim()) return;
    if (line.length > maxLine) { partial = true; return; }
    let event;
    try { event = JSON.parse(line); } catch { partial = true; return; }
    if (event?.type === 'item.completed' && event.item?.type === 'agent_message' && typeof event.item.text === 'string') {
      message = event.item.text.slice(-65_536);
    }
    if (event?.type === 'turn.completed' || event?.type === 'turn.failed') terminal = true;
    const entry = normalize(event);
    if (!entry) return;
    entry.observedAt = new Date().toISOString();
    const size = Buffer.byteLength(JSON.stringify(entry)) + 1;
    if (events.length === maxEvents || bytes + size > maxActivityBytes) partial = true;
    else {
      events.push(entry);
      bytes += size;
    }
  }

  return {
    append(chunk) {
      const lines = String(chunk).split('\n');
      for (const line of lines.slice(0, -1)) {
        if (!discardLine) consume(pending + line);
        discardLine = false;
        pending = '';
      }
      if (!discardLine) {
        pending += lines.at(-1);
        if (pending.length > maxLine) {
          discardLine = true;
          partial = true;
          pending = '';
        }
      }
    },
    finish() {
      if (!discardLine && pending) consume(pending);
      return { message, activity: { events, partial: partial || !terminal } };
    },
  };
}
