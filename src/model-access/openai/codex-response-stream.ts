import { observeCodexUsage, type ProviderOutcome, type ProviderUsage } from './codex-usage.js';

const MAX_TOKEN_COUNT_BYTES = 4_096;
const MAX_STREAM_BYTES = 16_777_216;

export async function readInputTokenCount(response: Response): Promise<number> {
  const reader = response.body?.getReader();
  if (!reader) throw Error('Missing provider token count');
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const bodyChunk = await reader.read();
      if (bodyChunk.done) break;
      bytes += bodyChunk.value.length;
      if (bytes > MAX_TOKEN_COUNT_BYTES) throw Error('Provider token count response too large');
      chunks.push(bodyChunk.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const result: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  return tokenCount(result);
}

function tokenCount(usagePayload: unknown): number {
  if (usagePayload === null || typeof usagePayload !== 'object' || Array.isArray(usagePayload)) throw Error('Invalid model request');
  const usageRecord = usagePayload as Record<string, unknown>;
  if (usageRecord.object !== 'response.input_tokens' || typeof usageRecord.input_tokens !== 'number') throw Error('Invalid provider token count');
  return usageRecord.input_tokens;
}

/** Relay SSE bytes and record provider usage only after a complete stream. */
export async function responseStream(response: Response, record: (counters: ProviderUsage) => void,
  settle?: (outcome: ProviderOutcome | 'interrupted', counters?: ProviderUsage) => void): Promise<Response> {
  if (!response.headers.get('content-type')?.startsWith('text/event-stream') || !response.body) {
    await response.body?.cancel();
    throw Error('Invalid model stream');
  }
  const reader = response.body.getReader();
  let counters: ProviderUsage | undefined;
  const observer = observeCodexUsage(value => { counters = value; });
  const chunks = boundedChunks(reader, chunk => observer.push(chunk));
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const chunk = await chunks();
        if (chunk) {
          controller.enqueue(chunk);
          return;
        }
        const usage = observer.complete() ? counters : undefined;
        if (usage) record(usage);
        settle?.(observer.outcome() ?? 'interrupted', usage);
        controller.close();
        reader.releaseLock();
      } catch {
        await reader.cancel().catch(() => {});
        settle?.('interrupted');
        controller.error(Error('Model stream interrupted'));
      }
    },
    async cancel() { try { await reader.cancel(); } catch { /* The provider stream may already be closed. */ } finally { settle?.('interrupted'); } },
  });
  return new Response(stream, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store' } });
}

function boundedChunks(reader: ReadableStreamDefaultReader<Uint8Array>, observe: (chunk: Uint8Array) => void) {
  let bytes = 0;
  return async (): Promise<Uint8Array | undefined> => {
    const chunk = await reader.read();
    if (chunk.done) return;
    bytes += chunk.value.length;
    if (bytes > MAX_STREAM_BYTES) throw Error('Model stream byte limit reached');
    observe(chunk.value);
    return chunk.value;
  };
}
