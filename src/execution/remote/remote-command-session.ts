import type { Readable, Writable } from 'node:stream';
import { MAX_FRAME_BYTES, type RemoteReply, type TunnelFrame } from './remote-frames.js';
import { GatewayTunnels } from './remote-gateway-tunnels.js';

export interface RemoteRequestLimits { timeoutMs: number; signal?: AbortSignal | undefined }
export interface RemoteSession {
  request<T = unknown>(operation: string, requestPayload: unknown, limits: RemoteRequestLimits): Promise<T>;
  forward(address: string, port: number): Promise<void>;
  close(): Promise<void>;
}
type Pending = { id: number; operation: string; resolve(responsePayload: unknown): void; reject(error: Error): void };

/** Multiplex gateway traffic and worker commands over the authenticated provider command stream. */
export function commandSession(input: Writable, output: Readable, stop: () => Promise<void>): RemoteSession {
  const channel = new CommandChannel(input, output);
  return {
    request: (operation, requestPayload, limits) => channel.request(operation, requestPayload, limits),
    forward: (address, port) => channel.forward(address, port),
    async close() {
      if (channel.close()) await stop();
    },
  };
}

class CommandChannel {
  private counter = 0;
  private unread = Buffer.alloc(0);
  private failed = false;
  private closed = false;
  private pending: Pending | undefined;
  private readonly tunnels: GatewayTunnels;

  constructor(private readonly input: Writable, output: Readable) {
    this.tunnels = new GatewayTunnels(input, () => !this.closed && !this.failed);
    input.on('error', this.fail);
    output.on('error', this.fail);
    output.on('end', () => { if (!this.closed) this.fail(); });
    output.on('data', (chunk: Buffer) => this.receive(chunk));
  }

  async request<T>(operation: string, requestPayload: unknown, { timeoutMs, signal }: RemoteRequestLimits): Promise<T> {
    if (this.pending || this.failed || this.closed || signal?.aborted || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1)
      throw Error('Infrastructure session unavailable');
    const frame = { id: ++this.counter, operation, value: requestPayload };
    if (Buffer.byteLength(JSON.stringify(frame)) > MAX_FRAME_BYTES) throw Error('Infrastructure request too large');
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise<T>((resolve, reject) => {
        this.pending = { id: frame.id, operation, resolve: responsePayload => resolve(responsePayload as T), reject };
        timer = setTimeout(this.fail, timeoutMs);
        signal?.addEventListener('abort', this.fail, { once: true });
        this.input.write(JSON.stringify(frame) + '\n');
      });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', this.fail);
    }
  }

  async forward(address: string, port: number): Promise<void> {
    this.tunnels.bind(port);
    await this.request('forward', { address, port }, { timeoutMs: 20_000 });
  }

  close(): boolean {
    if (this.closed) return false;
    this.closed = true;
    this.fail();
    this.input.end();
    return true;
  }

  private fail = (): void => {
    this.failed = true;
    this.pending?.reject(Error('Infrastructure command stream failed'));
    this.pending = undefined;
    this.tunnels.close();
  };

  private receive(chunk: Buffer): void {
    this.unread = Buffer.concat([this.unread, chunk]);
    try {
      let end: number;
      while ((end = this.unread.indexOf(10)) !== -1) {
        if (end > MAX_FRAME_BYTES) throw Error('Infrastructure frame exceeds byte limit');
        const frame = JSON.parse(this.unread.subarray(0, end).toString('utf8')) as RemoteReply & TunnelFrame;
        this.unread = this.unread.subarray(end + 1);
        if (frame.tunnel === undefined) this.completeRequest(frame);
        else this.tunnels.receive(frame);
      }
      if (this.unread.length > MAX_FRAME_BYTES) throw Error('Infrastructure frame exceeds byte limit');
    } catch {
      this.fail();
    }
  }

  private completeRequest(frame: RemoteReply): void {
    const pending = this.pending;
    if (!pending || frame.id !== pending.id || typeof frame.ok !== 'boolean') throw Error('Unexpected infrastructure reply');
    this.pending = undefined;
    if (frame.ok) pending.resolve(frame.value);
    else pending.reject(Error(`Remote worker ${pending.operation} failed`));
  }
}
