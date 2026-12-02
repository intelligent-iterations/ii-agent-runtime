import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { isIPv4 } from 'node:net';
import { ToolError, type ToolSession } from '../permissions/tool-session.js';
import { assertToolSessionAdmitted } from '../permissions/tool-preflight.js';
import { MAX_GATEWAY_BYTES, parseGatewayRequest, readGatewayBody, sendGatewayResponse, type GatewayRequest } from './gateway-http.js';
import { forwardRepositoryRequest, type RepositoryGrant } from './repository-proxy.js';

export type { RepositoryGrant } from './repository-proxy.js';

interface WorkerGatewayOptions {
  address: string;
  grants: RepositoryGrant[];
  model: { respond(modelRequest: unknown): Promise<Response> };
  signal: AbortSignal;
  fetch?: typeof fetch;
  /** Exact request paths denied by the caller, in addition to credential scope. */
  deniedRequests?: ReadonlyArray<{ method: string; path: string }>;
  /** Scoped mode exposes only these tools. */
  tools?: ToolSession;
}

interface GatewayAccess {
  grants: ReadonlyMap<string, RepositoryGrant>;
  deniedRequests: ReadonlySet<string>;
  fetch: typeof fetch;
  signal: AbortSignal;
  tools: ToolSession | undefined;
  model: WorkerGatewayOptions['model'];
  countBytes(size: number): number;
}

interface GatewaySession {
  token: string;
  host: string;
  requests: number;
  transferredBytes: number;
  active: number;
}

export async function openWorkerGateway(gatewayOptions: WorkerGatewayOptions) {
  const grants = validatedGrants(gatewayOptions);
  const deniedRequests = deniedPaths(gatewayOptions.deniedRequests ?? []);
  const abort = new AbortController();
  const session: GatewaySession = { token: randomBytes(32).toString('hex'), host: '', requests: 0, transferredBytes: 0, active: 0 };
  const access: GatewayAccess = {
    grants, deniedRequests, fetch: gatewayOptions.fetch ?? fetch, tools: gatewayOptions.tools, model: gatewayOptions.model,
    signal: AbortSignal.any([gatewayOptions.signal, abort.signal]),
    countBytes: size => session.transferredBytes += size,
  };
  const pending = new Set<Promise<void>>();
  const server = createServer((request, response) => {
    const operation = handleRequest(request, response, { session, access });
    pending.add(operation);
    void operation.finally(() => pending.delete(operation));
  });
  const port = await listen(server, gatewayOptions.address);
  session.host = `${gatewayOptions.address}:${port}`;
  let closed: Promise<void> | undefined;
  return {
    endpoint: `http://${session.host}`, port, token: session.token,
    snapshot: () => ({ requests: session.requests, transferredBytes: session.transferredBytes }),
    close: () => closed ??= closeGateway(server, abort, pending),
  };
}

function validatedGrants(gatewayOptions: WorkerGatewayOptions): ReadonlyMap<string, RepositoryGrant> {
  if (gatewayOptions.tools) assertToolSessionAdmitted(gatewayOptions.tools);
  if (!isIPv4(gatewayOptions.address) || gatewayOptions.address === '0.0.0.0') throw Error('Gateway must bind a specific IPv4 interface');
  const grants = new Map(gatewayOptions.grants.map(grant => [grant.repository.toLowerCase(), grant]));
  const scoped = !!gatewayOptions.tools;
  if (scoped === !!grants.size || grants.size > 11 || grants.size !== gatewayOptions.grants.length) throw Error('Invalid gateway grants');
  for (const [repository, grant] of grants) {
    if (!/^[a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+$/.test(repository) || !grant.token) throw Error('Invalid gateway grant');
  }
  return grants;
}

function deniedPaths(rules: NonNullable<WorkerGatewayOptions['deniedRequests']>): ReadonlySet<string> {
  return new Set(rules.map(rule => {
    if (!/^[A-Z]+$/.test(rule.method) || !/^\/[A-Za-z0-9._/-]+$/.test(rule.path) || rule.path.includes('..') || rule.path.includes('//'))
      throw Error('Invalid gateway request policy');
    return `${rule.method} ${rule.path}`;
  }));
}

async function handleRequest(message: IncomingMessage, response: ServerResponse,
  { session, access }: { session: GatewaySession; access: GatewayAccess }): Promise<void> {
  if (++session.requests > 1000 || session.active >= 8 || session.transferredBytes >= MAX_GATEWAY_BYTES) {
    deny(response, 429);
    return;
  }
  if (access.signal.aborted || message.headers.host !== session.host || !authenticated(message.headers.authorization, session.token)) {
    deny(response, 403);
    return;
  }
  session.active++;
  try {
    const request = parseGatewayRequest(message, session.host);
    const upstream = await dispatch(request, access);
    await sendGatewayResponse(upstream, response, access);
  } catch (error) {
    if (response.headersSent) response.destroy();
    else deny(response, failureStatus(error));
  } finally {
    session.active--;
  }
}

async function dispatch(request: GatewayRequest, access: GatewayAccess): Promise<Response> {
  const { method, url } = request;
  if (access.deniedRequests.has(`${method} ${url.pathname}`)) throw Error('Request denied by policy');
  const tools = access.tools;
  if (tools && toolListRequest(request)) {
    return Response.json(tools.tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })));
  }
  if (method === 'POST' && !url.search) {
    if (tools && /^\/tools\/[a-zA-Z0-9._-]+$/.test(url.pathname)) return invokeTool(request, access, tools);
    if (url.pathname === '/v1/responses') return invokeModel(request, access);
  }
  if (tools) throw new ToolError('TOOL_DENIED');
  return forwardRepositoryRequest(request, access);
}

function toolListRequest({ method, url }: GatewayRequest): boolean {
  return method === 'GET' && url.pathname === '/tools' && !url.search;
}

async function invokeTool(request: GatewayRequest, access: GatewayAccess, tools: ToolSession): Promise<Response> {
  if (request.message.headers['content-encoding']) throw new ToolError('TOOL_INVALID_INPUT');
  const input = await readJsonInput(request, access);
  return Response.json(await tools.invoke(request.url.pathname.slice('/tools/'.length), input, access.signal));
}

async function invokeModel(request: GatewayRequest, access: GatewayAccess): Promise<Response> {
  if (request.message.headers['content-encoding']) throw Error('Encoded model input not supported');
  return access.model.respond(await readJsonInput(request, access));
}

async function readJsonInput(request: GatewayRequest, access: GatewayAccess): Promise<unknown> {
  const payload = await readGatewayBody(request.message, 1048576);
  access.countBytes(payload.length);
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload));
}

function authenticated(header: string | undefined, secret: string): boolean {
  let candidate = header?.startsWith('Bearer ') ? header.slice(7) : '';
  if (header?.startsWith('Basic ')) {
    const basic = Buffer.from(header.slice(6), 'base64').toString('utf8');
    if (basic.startsWith('agent:')) candidate = basic.slice(6);
  }
  const bytes = Buffer.from(candidate);
  return bytes.length === secret.length && timingSafeEqual(bytes, Buffer.from(secret));
}

function failureStatus(error: unknown): number {
  if (!(error instanceof ToolError)) return 502;
  if (error.code === 'TOOL_DENIED') return 403;
  return error.code === 'TOOL_INVALID_INPUT' ? 400 : 502;
}

function deny(response: ServerResponse, status: number): void {
  response.writeHead(status, { 'content-type': 'text/plain', 'cache-control': 'no-store' });
  response.end('Agent gateway request denied.');
}

async function listen(server: Server, host: string): Promise<number> {
  server.requestTimeout = 30000;
  server.headersTimeout = 10000;
  server.maxHeadersCount = 30;
  server.listen(0, host);
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Gateway bind failed');
  return address.port;
}

async function closeGateway(server: Server, abort: AbortController, pending: ReadonlySet<Promise<void>>): Promise<void> {
  abort.abort();
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  await Promise.allSettled(pending);
}
