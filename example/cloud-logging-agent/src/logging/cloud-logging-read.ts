import { defineTool, type ToolOperation } from '@intelligent-iterations/ii-agent-runtime/runtime';
import { filterFor, LOG_VIEW_PATTERN, MAX_ENTRIES, MAX_WINDOW_MS, RESOURCE_TYPES,
  summarize, type LogEntry, type LogWindow, type ResourceType, type Scope } from './cloud-logging-query.js';
import { cloudLoggingErrors } from './cloud-logging-tool.js';

// The only Cloud Logging endpoint this tool calls.
export const LOGGING_API = 'https://logging.googleapis.com';
const ERROR_SEVERITIES = new Set(['ERROR', 'CRITICAL', 'ALERT', 'EMERGENCY']);
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

async function readJson(response: Response): Promise<LoggingPage> {
  const reader = response.body?.getReader();
  if (!reader) return {};
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > MAX_RESPONSE_BYTES) throw Error('Cloud Logging response too large');
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

/**
 * Application-owned adapter for Cloud Logging `entries.list`. It implements this one read; the agent cannot supply
 * a filter, endpoint, resource type or other project. Grants pin `project` and `resource` exactly.
 */
export interface CloudLoggingReadOptions {
  resourceType: ResourceType; now?: () => number;
  /** Defaults to the global fetch. Tests inject one that redirects these Google calls to an emulator. */
  fetch?: typeof fetch;
  /** Trusted configuration, never agent input: read through this view, e.g. `locations/global/buckets/_Default/views/api-errors`. */
  logView?: string;
  /** Waits before retrying a transient Google error (HTTP 429, 500, 503); default 1 s then 3 s. */
  retryDelaysMs?: readonly number[];
}

const TRANSIENT = new Set([429, 500, 503]);
const pause = (delayMs: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal.aborted) { reject(signal.reason); return; }
  const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, delayMs);
  const abort = () => { clearTimeout(timer); reject(signal.reason); };
  signal.addEventListener('abort', abort, { once: true });
});

interface LoggingPage { entries?: LogEntry[]; nextPageToken?: string }
interface LoggingQuery {
  scope: Scope;
  window: LogWindow;
  resourceName: string;
  filter: string;
}
interface LoggingTransport {
  fetch: typeof fetch;
  authorization: string;
  signal: AbortSignal;
  retryDelaysMs: readonly number[];
}
interface CollectedEntries { entries: LogEntry[]; truncated: boolean }

const MAX_PAGES = 10;
const RETRY_DELAYS_MS = [1000, 3000];

function createCloudLoggingRead(readOptions: CloudLoggingReadOptions): ToolOperation['execute'] {
  validateReadOptions(readOptions);
  const request = readOptions.fetch ?? fetch;
  return async (input, credential, { signal }) => {
    const query = buildQuery(input, readOptions);
    const transport: LoggingTransport = {
      fetch: request, authorization: `Bearer ${credential.values.accessToken}`, signal,
      retryDelaysMs: readOptions.retryDelaysMs ?? RETRY_DELAYS_MS,
    };
    const collected = await collectEntries(query, transport);
    return summarize(collected, query.scope, query.window);
  };
}

function validateReadOptions(readOptions: CloudLoggingReadOptions): void {
  if (!Object.hasOwn(RESOURCE_TYPES, readOptions.resourceType)) throw Error('Unsupported resource type');
  if (readOptions.logView !== undefined && !new RegExp(LOG_VIEW_PATTERN).test(readOptions.logView)) throw Error('Invalid log view');
}

function buildQuery(toolArguments: Parameters<ToolOperation['execute']>[0], readOptions: CloudLoggingReadOptions): LoggingQuery {
  const start = toolArguments.startTime as number;
  const end = toolArguments.endTime as number;
  if (end <= start || end - start > MAX_WINDOW_MS || end > (readOptions.now?.() ?? Date.now()) + 60_000)
    throw Error('Invalid time window');
  const scope: Scope = { project: toolArguments.project as string, resourceType: readOptions.resourceType, resource: toolArguments.resource as string };
  return { scope, window: { start, end }, filter: filterFor(scope, start, end),
    resourceName: readOptions.logView ? `projects/${scope.project}/${readOptions.logView}` : `projects/${scope.project}` };
}

async function collectEntries(query: LoggingQuery, transport: LoggingTransport): Promise<CollectedEntries> {
  const collected = new Map<string, LogEntry>();
  const tokens = new Set<string>();
  let pageToken: string | undefined;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const body = JSON.stringify({
      resourceNames: [query.resourceName], filter: query.filter, orderBy: 'timestamp desc',
      pageSize: Math.min(1000, MAX_ENTRIES - collected.size), pageToken,
    });
    const logPage = await readPage(transport, body);
    appendMatchingEntries(logPage.entries ?? [], query, collected);
    pageToken = logPage.nextPageToken || undefined;
    if (!pageToken) return { entries: [...collected.values()], truncated: false };
    if (collected.size >= MAX_ENTRIES || tokens.has(pageToken)) break;
    tokens.add(pageToken);
  }
  return { entries: [...collected.values()], truncated: true };
}

/** entries.list is a read. Retry transient Google errors within the caller's deadline. */
async function readPage(transport: LoggingTransport, body: string): Promise<LoggingPage> {
  const { fetch, authorization, signal, retryDelaysMs } = transport;
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(`${LOGGING_API}/v2/entries:list`, { method: 'POST', redirect: 'error', signal,
      headers: { authorization, 'content-type': 'application/json' }, body });
    if (response.ok) return readJson(response);
    await response.body?.cancel();
    const delay = retryDelaysMs[attempt];
    if (!TRANSIENT.has(response.status) || delay === undefined)
      throw Error(`Cloud Logging request failed (HTTP ${response.status})`);
    await pause(delay, signal);
  }
}

function appendMatchingEntries(entries: readonly LogEntry[], query: LoggingQuery, collected: Map<string, LogEntry>): void {
  for (const entry of entries) {
    if (!matchesQuery(entry, query)) continue;
    const identity = entry.insertId ?? JSON.stringify(entry);
    if (!collected.has(identity)) collected.set(identity, entry);
    if (collected.size === MAX_ENTRIES) break;
  }
}

/** Enforce the granted scope even if the provider widens its result. */
function matchesQuery(entry: LogEntry, { scope, window }: LoggingQuery): boolean {
  const label = RESOURCE_TYPES[scope.resourceType];
  const time = Date.parse(entry.timestamp ?? '');
  return entry.resource?.type === scope.resourceType && entry.resource.labels?.[label] === scope.resource
    && ERROR_SEVERITIES.has(entry.severity ?? '') && time >= window.start && time < window.end;
}

export function cloudLoggingOperation(readOptions: CloudLoggingReadOptions): ToolOperation {
  const execute = createCloudLoggingRead(readOptions);
  return { ...cloudLoggingErrors.operation, description: cloudLoggingErrors.describe(readOptions.resourceType), execute };
}

export function cloudLoggingTool(readOptions: CloudLoggingReadOptions, operation = cloudLoggingOperation(readOptions)) {
  return defineTool({ name: cloudLoggingErrors.name, operation, credential: cloudLoggingErrors.credential });
}
