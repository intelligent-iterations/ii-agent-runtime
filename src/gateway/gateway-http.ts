import { once } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';

export const MAX_GATEWAY_BYTES = 268_435_456;

export interface GatewayRequest {
  message: IncomingMessage;
  method: string;
  url: URL;
}

export function parseGatewayRequest(message: IncomingMessage, host: string): GatewayRequest {
  const requestTarget = message.url ?? '';
  const pathname = requestTarget.split('?')[0]!;
  if (requestTarget.length > 4096 || !requestTarget.startsWith('/') || requestTarget.startsWith('//') || /[%\\#\r\n]/.test(pathname) ||
      hasRelativeSegment(pathname)) throw Error('Invalid route');
  const url = new URL(requestTarget, `http://${host}`);
  if (hasRelativeSegment(url.pathname)) throw Error('Invalid route');
  return { message, url, method: message.method ?? '' };
}

export async function readGatewayBody(request: IncomingMessage, maximum: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maximum) throw Error('Request body limit');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function sendGatewayResponse(upstream: Response, response: ServerResponse,
  { signal, countBytes }: { signal: AbortSignal; countBytes(size: number): number }): Promise<void> {
  response.writeHead(upstream.status, {
    'content-type': upstream.headers.get('content-type') ?? 'application/octet-stream',
    'cache-control': 'no-store',
  });
  const reader = upstream.body?.getReader();
  if (!reader) {
    response.end();
    return;
  }
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.length;
      const transferred = countBytes(chunk.value.length);
      if (size > 67_108_864 || transferred > MAX_GATEWAY_BYTES || signal.aborted) throw Error('Response transfer limit');
      if (!response.write(chunk.value)) await once(response, 'drain', { signal });
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  response.end();
}

function hasRelativeSegment(pathname: string): boolean {
  return pathname.split('/').some(segment => segment === '.' || segment === '..');
}
