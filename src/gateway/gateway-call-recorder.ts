import { randomUUID } from 'node:crypto';
import { ToolError } from '../permissions/tool-session.js';
import { duringRun, recordEvent } from '../telemetry/current-run.js';
import type { RunContextRecorder } from '../telemetry/run-context.js';

/** A call the worker made through the gateway: what it asked to do, and the resources it named. */
export interface GatewayCall {
  tool: string;
  target: Readonly<Record<string, unknown>>;
  /** Arguments a grant restricts. Unlike a target these can be content, so a value is recorded only when it is a plain reference. */
  restrictedArguments?: Readonly<Record<string, unknown>>;
}

type Respond = () => Promise<Response>;
export type ObserveGatewayCall = (call: GatewayCall | undefined, respond: Respond) => Promise<Response>;

const TOOL_NAME = /^[A-Za-z0-9._-]{1,128}$/;
const TARGET_VALUE = /^[\w .:/@-]{1,200}$/;
/** The formats common providers give keys and tokens, and a password inside a URL. */
const CREDENTIAL_FORMATS = [
  /sk-[\w-]{8,}/i, /[spr]k_(?:live|test)_\w{8,}/, /gh[pousr]_\w{16,}/, /github_pat_\w{16,}/, /glpat-[\w-]{16,}/, /npm_\w{30,}/, /hf_\w{20,}/,
  /(?:AKIA|ASIA)[A-Z0-9]{16}/, /AIza[\w-]{30,}/, /ya29\.[\w.-]+/, /(?:xox[a-z]|xapp)-[\w-]{8,}/, /do[opr]_v1_\w{32,}/, /SG\.[\w-]{16,}\.[\w-]{16,}/,
  /eyJ[\w-]{8,}\.[\w-]+/,
].map(format => new RegExp(`(?<![A-Za-z0-9])${format.source}`, format.flags)).concat(/:\/\/[^/\s]*:[^/\s]*@/);

/**
 * Records every call and the gateway's decision on it: `tool.started` with what was asked, then `tool.completed` with
 * `allowed`, `refused` or `failed`, the status the worker got and how long it took. Request and response bodies are never
 * recorded. A call that is not described, such as a model request, is answered within the run, where its own session
 * records it. `currentRecorder` is asked at each call, because a gateway can join its run after it opens.
 */
export function gatewayCallObserver(currentRecorder: () => RunContextRecorder | false, gatewayToken: string): ObserveGatewayCall {
  return async (call, respond) => {
    const recorder = currentRecorder();
    if (!recorder || !call) return duringRun(recorder, respond);
    const startedAtMs = performance.now();
    const asked = { ...recordableCall(call, gatewayToken), callId: randomUUID() };
    recordEvent(recorder, 'gateway', 'tool.started', asked);
    const complete = (verdict: 'allowed' | 'refused' | 'failed', status: number) => recordEvent(recorder, 'gateway', 'tool.completed',
      { ...asked, verdict, status, durationMs: Math.round(performance.now() - startedAtMs) });
    try {
      const response = await duringRun(recorder, respond);
      complete(response.status < 400 ? 'allowed' : 'failed', response.status);
      return response;
    } catch (error) {
      const status = gatewayFailureStatus(error);
      complete(status === 403 ? 'refused' : 'failed', status);
      throw error;
    }
  };
}

/** The status the worker gets when a call fails: 403 when policy refuses it, 400 for invalid input, otherwise 502. */
export function gatewayFailureStatus(error: unknown): number {
  if (!(error instanceof ToolError)) return 502;
  if (error.code === 'TOOL_DENIED') return 403;
  return error.code === 'TOOL_INVALID_INPUT' ? 400 : 502;
}

/**
 * What a call names is the worker's text, so only plain references are kept, and nothing that looks like a credential or
 * holds the gateway's own token. A secret in no known format cannot be told from a name.
 */
function recordableCall({ tool, target, restrictedArguments = {} }: GatewayCall, gatewayToken: string): Record<string, string> {
  const recordable = (value: unknown, pattern: RegExp) => {
    const text = typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? String(value) : '';
    return pattern.test(text) && !text.includes(gatewayToken) && !CREDENTIAL_FORMATS.some(format => format.test(text)) ? text : undefined;
  };
  const named = (values: Readonly<Record<string, unknown>>) => Object.entries(values).filter(([, value]) => value !== undefined);
  const fields = named(target).map(([field, value]) => [field, recordable(value, TARGET_VALUE) ?? `(invalid ${field})`]);
  const restricted = named(restrictedArguments).flatMap(([field, value]) => {
    const text = recordable(value, TARGET_VALUE);
    return text === undefined ? [] : [[field, text]];
  });
  // The tool's name goes last, so a field called `tool` cannot replace it.
  return { ...Object.fromEntries([...fields, ...restricted]), tool: recordable(tool, TOOL_NAME) ?? '(invalid tool)' };
}
