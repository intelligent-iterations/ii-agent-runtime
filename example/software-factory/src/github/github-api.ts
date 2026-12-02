export class GitHubError extends Error {
  constructor(readonly code: string, readonly status?: number) {
    super(`GitHub request failed (${code}${status ? `, HTTP ${status}` : ''})`);
    this.name = 'GitHubError';
  }
}
export interface GitHubResponse { status: number; body: unknown; requestId: string | null }
export interface GitHubApi {
  request(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: unknown): Promise<GitHubResponse>;
  readonly requests: number;
}

interface GitHubApiOptions {
  credential: () => string | Promise<string>;
  fetch?: typeof fetch;
  maxRequests?: number;
  maxResponseBytes?: number;
  timeoutMs?: number;
}
type GitHubMethod = Parameters<GitHubApi['request']>[0];
const API_ORIGIN = 'https://api.github.com';

/** No retries for mutations; callers must reconcile uncertain writes with provider evidence. */
export function createGitHubApi(apiOptions: GitHubApiOptions): GitHubApi {
  const transport = apiOptions.fetch ?? fetch;
  const limits = requestLimits(apiOptions);
  let requests = 0;
  return {
    get requests() { return requests; },
    async request(method, path, body) {
      const url = githubUrl(path);
      if (++requests > limits.maxRequests) throw new GitHubError('REQUEST_LIMIT');
      const token = await resolveToken(() => apiOptions.credential());
      const response = await sendRequest({ method, url, body, token }, transport, limits.timeoutMs);
      return readResponse(response, limits.maxBytes);
    },
  };
}

function requestLimits(apiOptions: GitHubApiOptions): { maxRequests: number; maxBytes: number; timeoutMs: number } {
  const maxRequests = apiOptions.maxRequests ?? 100;
  const maxBytes = apiOptions.maxResponseBytes ?? 1_048_576;
  const timeoutMs = apiOptions.timeoutMs ?? 20_000;
  if (![maxRequests, maxBytes, timeoutMs].every(value => Number.isSafeInteger(value) && value > 0)
      || maxRequests > 1_000 || maxBytes > 10_485_760 || timeoutMs > 60_000) throw new GitHubError('INVALID_LIMIT');
  return { maxRequests, maxBytes, timeoutMs };
}

function githubUrl(path: string): URL {
  if (!path.startsWith('/') || path.startsWith('//') || /[\\\r\n#]/.test(path)) throw new GitHubError('INVALID_PATH');
  const url = new URL(path, API_ORIGIN);
  if (url.origin !== API_ORIGIN) throw new GitHubError('INVALID_ORIGIN');
  return url;
}

async function resolveToken(credential: GitHubApiOptions['credential']): Promise<string> {
  let token: string;
  try { token = await credential(); }
  catch { throw new GitHubError('CREDENTIAL'); }
  if (!token || /[\r\n]/.test(token)) throw new GitHubError('CREDENTIAL');
  return token;
}

async function sendRequest({ method, url, body, token }: {
  method: GitHubMethod; url: URL; body: unknown; token: string;
}, transport: typeof fetch, timeoutMs: number): Promise<Response> {
  try {
    return await transport(url, { method, redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  } catch { throw new GitHubError('TRANSPORT'); }
}

async function readResponse(response: Response, maxBytes: number): Promise<GitHubResponse> {
  const reader = response.body?.getReader();
  const content = reader ? await readBody(reader, maxBytes) : Buffer.alloc(0);
  const body = responseJson(content, response.status);
  return { status: response.status, body, requestId: response.headers.get('x-github-request-id') };
}

async function readBody(reader: ReadableStreamDefaultReader<Uint8Array>, maxBytes: number): Promise<Buffer> {
  const parts: Uint8Array[] = [];
  let received = 0;
  try {
    for (;;) {
      const bodyChunk = await reader.read();
      if (bodyChunk.done) break;
      received += bodyChunk.value.length;
      if (received > maxBytes) throw new GitHubError('RESPONSE_LIMIT');
      parts.push(bodyChunk.value);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    if (error instanceof GitHubError) throw error;
    throw new GitHubError('RESPONSE_TRANSPORT');
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(parts);
}

function responseJson(content: Buffer, status: number): unknown {
  if (!content.length) return null;
  try { return JSON.parse(content.toString('utf8')); }
  catch { throw new GitHubError('RESPONSE_FORMAT', status); }
}

export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new GitHubError('RESPONSE_SHAPE');
  return value as Record<string, unknown>;
}
export function positiveId(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) throw new GitHubError('RESPONSE_ID');
  return value as number;
}
export async function getRecord(api: GitHubApi, path: string): Promise<Record<string, unknown>> {
  const apiResponse = await api.request('GET', path);
  if (apiResponse.status !== 200) throw new GitHubError('HTTP', apiResponse.status);
  return record(apiResponse.body);
}
