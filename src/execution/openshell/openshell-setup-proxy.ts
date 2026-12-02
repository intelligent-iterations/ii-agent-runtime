import { randomBytes, timingSafeEqual } from 'node:crypto';
import { Resolver } from 'node:dns/promises';
import { createServer, request as httpRequest, type IncomingMessage, type OutgoingHttpHeaders, type Server, type ServerResponse } from 'node:http';
import { connect, isIPv4, type Socket } from 'node:net';

interface AddressRange {
  first: number;
  second?: readonly [minimum: number, maximum: number];
  third?: number;
}

const nonPublicNetworks: readonly AddressRange[] = [
  { first: 0 }, { first: 10 }, { first: 127 },
  { first: 100, second: [64, 127] }, { first: 169, second: [254, 254] }, { first: 172, second: [16, 31] },
  { first: 192, second: [0, 0] }, { first: 192, second: [168, 168] }, { first: 192, second: [88, 88], third: 99 },
  { first: 198, second: [18, 19] }, { first: 198, second: [51, 51], third: 100 },
  { first: 203, second: [0, 0], third: 113 },
];

/** Deliberately IPv4-only: unknown and special address families fail closed. */
export function publicSetupAddress(address: string): boolean {
  if (!isIPv4(address)) return false;
  const [first, second, third] = address.split('.').map(Number) as [number, number, number, number];
  return first < 224 && !nonPublicNetworks.some(range => withinRange({ first, second, third }, range));
}

function withinRange(address: { first: number; second: number; third: number }, range: AddressRange): boolean {
  if (address.first !== range.first) return false;
  if (range.second && (address.second < range.second[0] || address.second > range.second[1])) return false;
  return range.third === undefined || address.third === range.third;
}

/** Validate every answer, then connect to the validated literal; never resolve again at connect time. */
export async function resolveSetupDestination(host: string, resolve: (host: string) => Promise<string[]> = host => new Resolver({ timeout: 3000, tries: 1 }).resolve4(host)): Promise<string> {
  if (!/^[a-zA-Z0-9.-]{1,253}$/.test(host)) throw Error('Setup destination denied');
  const addresses = isIPv4(host) ? [host] : await resolve(host);
  if (!addresses.length || addresses.some(item => !publicSetupAddress(item))) throw Error('Setup destination denied');
  return addresses[0]!;
}

const MAX_PROXY_CONNECTIONS = 64;
const MAX_PROXY_REQUESTS = 4_096;
const MAX_PROXY_BYTES = 512 * 1_048_576;
const requestHopHeaders = ['connection', 'proxy-authorization', 'proxy-connection', 'keep-alive', 'te', 'trailer',
  'transfer-encoding', 'upgrade'];
const responseHopHeaders = ['connection', 'keep-alive', 'proxy-authenticate', 'upgrade'];

/** Ephemeral, authenticated HTTP(S) package egress. */
export async function openSetupProxy(address: string, signal: AbortSignal) {
  const token = randomBytes(32).toString('hex');
  const proxy = new SetupProxy(token);
  if (signal.aborted) throw Error('Setup canceled');
  const port = await proxy.listen(address);
  const stop = () => proxy.close();
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) {
    stop();
    throw Error('Setup canceled');
  }
  return { port, url: `http://setup:${token}@${address}:${port}`, close() {
    signal.removeEventListener('abort', stop);
    stop();
  } };
}

class SetupProxy {
  private readonly resolver = new Resolver({ timeout: 3_000, tries: 1 });
  private readonly sockets = new Set<Socket>();
  private readonly authorization: Buffer;
  private readonly server: Server;
  private closed = false;
  private requests = 0;
  private bytes = 0;

  constructor(token: string) {
    this.authorization = Buffer.from(`Basic ${Buffer.from(`setup:${token}`).toString('base64')}`);
    this.server = createServer({ maxHeaderSize: 16_384, requestTimeout: 30_000, headersTimeout: 10_000 }, (request, response) => {
      void this.forwardHttp(request, response).catch(() => {
        if (!response.headersSent) response.writeHead(403);
        response.end();
      });
    });
    this.server.on('connection', this.track);
    this.server.on('connect', (request, client, head) => {
      void this.forwardTls(request, client as Socket, head).catch(() => client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'));
    });
    this.server.on('upgrade', (_request, socket) => socket.destroy());
    this.server.on('clientError', (_error, socket) => socket.destroy());
  }

  async listen(address: string): Promise<number> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, address, resolve);
    });
    return (this.server.address() as { port: number }).port;
  }

  close(): void {
    this.closed = true;
    this.resolver.cancel();
    for (const socket of this.sockets) socket.destroy();
    this.server.close();
  }

  private track = (socket: Socket): boolean => {
    if (this.closed || this.sockets.size >= MAX_PROXY_CONNECTIONS) {
      socket.destroy();
      return false;
    }
    this.sockets.add(socket);
    socket.setTimeout(30_000, () => socket.destroy());
    socket.on('error', () => socket.destroy());
    socket.on('close', () => this.sockets.delete(socket));
    socket.on('data', chunk => {
      this.bytes += chunk.length;
      if (this.bytes > MAX_PROXY_BYTES) this.close();
    });
    return true;
  };

  private admit(request: IncomingMessage): void {
    const actual = Buffer.from(request.headers['proxy-authorization'] ?? '');
    if (this.closed || ++this.requests > MAX_PROXY_REQUESTS || actual.length !== this.authorization.length
      || !timingSafeEqual(actual, this.authorization)) throw Error('denied');
  }

  private async destination(hostname: string): Promise<string> {
    return resolveSetupDestination(hostname, host => this.resolver.resolve4(host));
  }

  private async forwardHttp(request: IncomingMessage, response: ServerResponse): Promise<void> {
    this.admit(request);
    const url = parseProxyUrl(request.url ?? '');
    const destinationAddress = await this.destination(url.hostname);
    if (this.closed || request.destroyed) throw Error('closed');
    const headers = endToEndHeaders({ ...request.headers, host: url.host }, requestHopHeaders);
    const upstream = httpRequest({ host: destinationAddress, port: 80, method: request.method, path: url.pathname + url.search, headers, agent: false },
      incoming => {
        response.writeHead(incoming.statusCode ?? 502, endToEndHeaders(incoming.headers, responseHopHeaders));
        incoming.pipe(response);
      });
    upstream.on('socket', this.track);
    upstream.on('error', () => response.destroy());
    response.on('close', () => upstream.destroy());
    request.on('aborted', () => upstream.destroy());
    request.pipe(upstream);
  }

  private async forwardTls(request: IncomingMessage, client: Socket, head: Buffer): Promise<void> {
    this.admit(request);
    const match = /^([a-zA-Z0-9.-]{1,253}):443$/.exec(request.url ?? '');
    if (!match) throw Error('denied');
    const destinationAddress = await this.destination(match[1]!);
    if (this.closed || client.destroyed) throw Error('closed');
    const upstream = connect({ host: destinationAddress, port: 443 });
    if (!this.track(upstream)) {
      client.destroy();
      return;
    }
    connectTunnel(client, upstream, head);
  }
}

function parseProxyUrl(value: string): URL {
  const url = new URL(value);
  if (url.protocol !== 'http:' || url.username || url.password || (url.port && url.port !== '80')) throw Error('denied');
  return url;
}

// Rebuild hop-by-hop headers, including names nominated by Connection.
function endToEndHeaders(headers: OutgoingHttpHeaders, discard: string[]): OutgoingHttpHeaders {
  const forwarded = { ...headers };
  const connection = String(headers.connection ?? '').toLowerCase().split(',').map(value => value.trim());
  for (const name of [...discard, ...connection]) delete forwarded[name];
  return forwarded;
}

function connectTunnel(client: Socket, upstream: Socket, head: Buffer): void {
  upstream.once('connect', () => {
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) upstream.write(head);
    client.pipe(upstream);
    upstream.pipe(client);
  });
  upstream.on('error', () => client.destroy());
  client.on('close', () => upstream.destroy());
  upstream.on('close', () => client.destroy());
}
