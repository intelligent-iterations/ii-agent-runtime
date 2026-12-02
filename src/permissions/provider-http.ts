import type { ToolContext, ToolCredential } from './tool-session.js';

export interface ProviderToolTransport { fetch?: typeof fetch }

/** Credentials go only to a fixed provider origin. Redirects and response headers never reach the agent. */
export async function providerJson(request: { url: URL; method?: string; body?: unknown; fetch?: typeof fetch },
  credential: ToolCredential, context: ToolContext): Promise<unknown> {
  const token = credential.values.accessToken;
  if (!token) throw Error('Access token unavailable');
  const response = await (request.fetch ?? fetch)(request.url, {
    method: request.method ?? 'GET', redirect: 'error',
    headers: { authorization: `Bearer ${token}`, accept: 'application/json', 'content-type': 'application/json' },
    signal: AbortSignal.any([context.signal, AbortSignal.timeout(Math.max(1, Math.min(30000, context.deadlineMs - Date.now())))]),
    ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
  });
  if (!response.ok) { await response.body?.cancel(); throw Error('Provider request failed'); }
  if (response.status === 204) return { completed: true };
  return readProviderJson(response);
}

export async function readProviderJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw Error('Provider response missing');
  let bytes = 0;
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const bodyChunk = await reader.read();
      if (bodyChunk.done) break;
      bytes += bodyChunk.value.length;
      if (bytes > 1048576) throw Error('Provider response limit');
      chunks.push(bodyChunk.value);
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
}
