import { setTimeout as delay } from 'node:timers/promises';
import { otlpSignals, type RunOtlpContext } from './run-otlp.js';
import type { RunJournalRecord } from './run-journal.js';

type OtlpSignal = keyof typeof otlpSignals;
type OtlpRequest = (url: URL, options: RequestInit) => Promise<Response>;

interface CollectorSettings {
  url: URL;
  headers: Headers;
  timeoutMs: number;
}

interface ExportOptions {
  env?: NodeJS.ProcessEnv;
  request?: OtlpRequest;
  warn?: (signal: OtlpSignal) => void;
}

const signalNames = Object.keys(otlpSignals) as OtlpSignal[];

const rejectedCount = { logs: 'rejectedLogRecords', traces: 'rejectedSpans', metrics: 'rejectedDataPoints' };
const retryable = new Set([429, 502, 503, 504]);
const transientConnectionErrors = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT']);
const EXPORTER_ENV_PREFIX = 'OTEL_EXPORTER_OTLP';

export function hasOtlpEndpoint(env: NodeJS.ProcessEnv = process.env): boolean {
  return !!(env.OTEL_EXPORTER_OTLP_ENDPOINT || signalNames
    .some(signal => env[`${signalPrefix(signal)}_ENDPOINT`]));
}

/** Exports only from the trusted launcher. Each signal is optional, time-bounded, and fail-open. */
export async function exportRunOtlp(record: RunJournalRecord | undefined, context: RunOtlpContext,
  { env = process.env, request = fetch,
  warn = signal => process.emitWarning(`Could not export OpenTelemetry ${signal}; the local run journal is available.`,
    { code: 'RUN_OTLP_EXPORT_FAILED' }) }: ExportOptions = {}): Promise<void> {
  if (!record?.run.finishedAt) return;
  await Promise.all(signalNames.map(async signalName => {
    try {
      const settings = collectorSettings(signalName, env);
      if (!settings) return;
      await postSignal(settings, { signalName, json: JSON.stringify(otlpSignals[signalName](record, context)), request });
    } catch {
      warn(signalName);
    }
  }));
}

function collectorSettings(signalName: OtlpSignal, env: NodeJS.ProcessEnv): CollectorSettings | undefined {
  const baseEndpoint = env[`${EXPORTER_ENV_PREFIX}_ENDPOINT`];
  const scoped = (suffix: string) => env[`${signalPrefix(signalName)}_${suffix}`] || undefined;
  const signalEndpoint = scoped('ENDPOINT');
  const endpoint = signalEndpoint ?? baseEndpoint;
  if (!endpoint) return undefined;
  const protocol = scoped('PROTOCOL') ?? (env[`${EXPORTER_ENV_PREFIX}_PROTOCOL`] || 'http/json');
  if (protocol !== 'http/json') throw Error('Unsupported OTLP protocol');
  const url = new URL(endpoint);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash)
    throw Error('Invalid OTLP endpoint');
  if (!signalEndpoint) url.pathname = `${url.pathname.replace(/\/+$/, '')}/v1/${signalName}`;
  const headers = collectorHeaders(env[`${EXPORTER_ENV_PREFIX}_HEADERS`], scoped('HEADERS'));
  const timeoutMs = Number(scoped('TIMEOUT') ?? (env[`${EXPORTER_ENV_PREFIX}_TIMEOUT`] || 10_000));
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) throw Error('OTLP timeout must be between 1 and 60,000 ms');
  return { url, headers, timeoutMs };
}

function signalPrefix(signalName: OtlpSignal) {
  return `${EXPORTER_ENV_PREFIX}_${signalName.toUpperCase()}`;
}

function collectorHeaders(defaultHeaders: string | undefined, signalHeaders: string | undefined) {
  const headers = new Headers();
  for (const fields of [defaultHeaders, signalHeaders]) {
    for (const pair of fields?.split(',') ?? []) {
      const separator = pair.indexOf('=');
      if (separator < 1) throw Error('Invalid OTLP header');
      headers.set(pair.slice(0, separator).trim(), decodeURIComponent(pair.slice(separator + 1).trim()));
    }
  }
  headers.set('content-type', 'application/json');
  return headers;
}

async function postSignal({ url, headers, timeoutMs }: CollectorSettings,
  { signalName, json, request }: { signalName: OtlpSignal; json: string; request: OtlpRequest }) {
  const abortSignal = AbortSignal.timeout(timeoutMs);
  const options: RequestInit = { method: 'POST', headers, body: json, signal: abortSignal, redirect: 'error' };
  for (let attempt = 0; ; attempt++) {
    let response;
    try { response = await request(url, options); }
    catch (error) {
      if (attempt || !transientConnectionErrors.has(((error as Error | undefined)?.cause as NodeJS.ErrnoException | undefined)?.code ?? '')) throw error;
      await delay(250, undefined, { signal: abortSignal });
      continue;
    }
    if (response.status === 200 || response.status === 202) {
      await confirmAccepted(response, signalName);
      return;
    }
    await response.body?.cancel();
    if (attempt >= 1 || !retryable.has(response.status)) throw Error('OTLP export failed');
    const waitMs = retryDelay(response.headers.get('retry-after'));
    if (waitMs >= timeoutMs) throw Error('OTLP Retry-After exceeds export timeout');
    await delay(waitMs, undefined, { signal: abortSignal });
  }
}

function retryDelay(retryAfter: string | null) {
  if (!retryAfter) return 250;
  const wait = /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now();
  return Number.isNaN(wait) ? 250 : Math.max(0, wait);
}

async function confirmAccepted(response: Response, signal: OtlpSignal) {
  if (!response.body) return;
  const format = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
  if (format && format !== 'application/json') {
    await response.body?.cancel();
    throw Error('Unexpected OTLP response encoding');
  }
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if ((bytes += value.length) > 16_384) throw Error('OTLP response limit exceeded');
      chunks.push(value);
    }
    if (!bytes) return;
    const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!result || typeof result !== 'object' || Array.isArray(result)) throw Error('Invalid OTLP response');
    const partial = result.partialSuccess;
    if (Number(partial?.[rejectedCount[signal]]) > 0 || partial?.errorMessage) throw Error('OTLP partial success');
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
