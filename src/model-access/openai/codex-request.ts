import { canonicalJson } from '../../configuration/runtime-configuration.js';

const forwardedFields = new Set(['model', 'input', 'instructions', 'tools', 'tool_choice', 'parallel_tool_calls', 'reasoning', 'text',
  'max_output_tokens', 'stream', 'store', 'include', 'prompt_cache_key', 'metadata', 'service_tier', 'truncation']);
/** Sent by Codex (session IDs, workspace paths, analytics flags); accepted but never forwarded to the provider. */
const droppedFields = ['client_metadata'];
function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw Error('Invalid model request');
  return value as Record<string, unknown>;
}


const tokenCountFields = ['model', 'input', 'instructions', 'tools', 'tool_choice', 'parallel_tool_calls', 'reasoning', 'text'];

export function codexRequest(rawModelRequest: unknown, model: string): Record<string, unknown> {
  // Clone validated JSON before using it for both token counting and generation.
  const body = object(JSON.parse(canonicalJson(rawModelRequest)));
  for (const key of droppedFields) delete body[key];
  if (!supportedRequest(body, model)) throw Error('Unsupported model request');
  if (body.tools !== undefined && !localTools(body.tools)) throw Error('Only local agent tools are permitted');
  rejectRemoteInput(body.input);
  body.store = false;
  body.stream = true;
  body.service_tier = 'default';
  return body;
}

export function tokenCountRequest(body: Record<string, unknown>): Record<string, unknown> {
  const selected: Record<string, unknown> = {};
  for (const key of tokenCountFields) {
    if (body[key] !== undefined) selected[key] = body[key];
  }
  return selected;
}

function supportedRequest(body: Record<string, unknown>, model: string): boolean {
  return Object.keys(body).every(key => forwardedFields.has(key)) && body.model === model && body.input !== undefined
    && (body.service_tier === undefined || body.service_tier === 'default') && body.store !== true
    && (body.stream === undefined || body.stream === true);
}

function localTools(value: unknown): boolean {
  return Array.isArray(value) && value.length <= 100 && value.every(tool => ['function', 'custom'].includes(String(object(tool).type)));
}

function rejectRemoteInput(value: unknown): void {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    value.forEach(rejectRemoteInput);
    return;
  }
  const inputItem = object(value);
  if (['input_image', 'input_file', 'input_audio', 'item_reference'].includes(String(inputItem.type))
      || ['image_url', 'file_url', 'file_id', 'audio_url'].some(key => Object.hasOwn(inputItem, key)))
    throw Error('Remote and multimodal inputs are not enabled');
  Object.values(inputItem).forEach(rejectRemoteInput);
}
