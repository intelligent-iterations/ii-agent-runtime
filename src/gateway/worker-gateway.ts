import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { isIPv4 } from 'node:net';
import { ToolError, type ToolSession } from '../permissions/tool-session.js';
import { assertToolSessionAdmitted } from '../permissions/tool-preflight.js';
import type { RunContextRecorder } from '../telemetry/run-context.js';
import { gatewayCallObserver, gatewayFailureStatus, type GatewayCall, type ObserveGatewayCall } from './gateway-call-recorder.js';
import { GatewayRun } from './gateway-run.js';
import { MAX_GATEWAY_BYTES, parseGatewayRequest, readGatewayBody, sendGatewayResponse, type GatewayRequest } from './gateway-http.js';
import { describeRepositoryRequest, forwardRepositoryRequest, type RepositoryGrant } from './repository-proxy.js';

export type { RepositoryGrant } from './repository-proxy.js';

interface WorkerGatewayOptions {
  address: string;
  grants: RepositoryGrant[];
  /** A session with a `snapshot`, such as the SDK's own, also puts the model usage on the run's record. */
  model: { respond(modelRequest: unknown): Promise<Response>; snapshot?: () => unknown };
  signal: AbortSignal;
  fetch?: typeof fetch;
  /** Exact request paths denied by the caller, in addition to credential scope. */
  deniedRequests?: ReadonlyArray<{ method: string; path: string }>;
  /** Scoped mode exposes only these tools. */
  tools?: ToolSession;
  /**
   * Where each request is recorded with the gateway's decision. Left out, that is the run the gateway works in, or a run
   * of its own (see `GatewayRun`). `false` records nothing.
   */
  record?: RunContextRecorder | false | undefined;
}

interface GatewayAccess {
  grants: ReadonlyMap<string, RepositoryGrant>;
  deniedRequests: ReadonlySet<string>;
  fetch: typeof fetch;
  signal: AbortSignal;
  tools: ToolSession | undefined;
  model: WorkerGatewayOptions['model'];
  observeCall: ObserveGatewayCall;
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
    observeCall: gatewayCallObserver(() => run.recorder(), session.token),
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
  const { model, tools } = gatewayOptions;
  const snapshot = () => ({ requests: session.requests, transferredBytes: session.transferredBytes });
  const run = new GatewayRun({ record: gatewayOptions.record, endpoint: session.host, tools, repositories: [...grants.keys()],
    usage: { gateway: snapshot, ...(model.snapshot ? { model: { session: model, snapshot: () => model.snapshot!() } } : {}) } });
  let closed: Promise<void> | undefined;
  return {
    endpoint: `http://${session.host}`, port, token: session.token,
    snapshot,
    close: () => closed ??= closeGateway(server, abort, pending).finally(() => run.close()),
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
    const request = readableRequest(message, session.host);
    const upstream = await access.observeCall(describeCall(request, access), () => dispatch(request, access));
    await sendGatewayResponse(upstream, response, access);
  } catch (error) {
    if (response.headersSent) response.destroy();
    else deny(response, gatewayFailureStatus(error));
  } finally {
    session.active--;
  }
}

/**
 * Requests are described before they are authorized, so a refused one is recorded too. Left out, unless a `deniedRequests`
 * rule refuses them, are tool calls, which describe themselves once read, the list of granted tools, and requests to the
 * model API, where the model session records the ones it serves.
 */
function describeCall(request: GatewayRequest | undefined, { tools, deniedRequests }: GatewayAccess): GatewayCall | undefined {
  if (!request) return { tool: 'otherRequest', target: { request: 'unreadable' } };
  const { method, url } = request;
  const describedElsewhere = url.pathname.startsWith('/v1/') || tools && (toolListRequest(request) || toolCallRequest(request));
  if (describedElsewhere && !deniedRequests.has(requestRule(request))) return undefined;
  return describeRepositoryRequest(request) ?? { tool: 'otherRequest', target: { request: `${method} ${url.pathname}` } };
}

/** The request, or undefined when its address cannot be read safely, as with a relative path segment. */
function readableRequest(message: IncomingMessage, host: string): GatewayRequest | undefined {
  try { return parseGatewayRequest(message, host); } catch { return undefined; }
}

/** The request as a `deniedRequests` rule names it. */
function requestRule({ method, url }: GatewayRequest): string {
  return `${method} ${url.pathname}`;
}

async function dispatch(request: GatewayRequest | undefined, access: GatewayAccess): Promise<Response> {
  if (!request) throw Error('Invalid route');
  const { method, url } = request;
  if (access.deniedRequests.has(requestRule(request))) throw new ToolError('TOOL_DENIED');
  const tools = access.tools;
  if (tools && toolListRequest(request)) {
    return Response.json(tools.tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })));
  }
  if (tools && toolCallRequest(request)) return invokeTool(request, access, tools);
  if (method === 'POST' && !url.search && url.pathname === '/v1/responses') return invokeModel(request, access);
  if (tools) throw new ToolError('TOOL_DENIED');
  return forwardRepositoryRequest(request, access);
}

function toolListRequest({ method, url }: GatewayRequest): boolean {
  return method === 'GET' && url.pathname === '/tools' && !url.search;
}

function toolCallRequest({ method, url }: GatewayRequest): boolean {
  return method === 'POST' && !url.search && /^\/tools\/[a-zA-Z0-9._-]+$/.test(url.pathname);
}

/** A call whose input cannot be read is recorded too, by its tool alone. */
async function invokeTool(request: GatewayRequest, access: GatewayAccess, tools: ToolSession): Promise<Response> {
  const name = request.url.pathname.slice('/tools/'.length);
  const [read] = await Promise.allSettled([readToolInput(request, access)]);
  return access.observeCall(describeToolCall(tools, name, read.status === 'fulfilled' ? read.value : undefined), async () => {
    if (read.status === 'rejected') throw read.reason;
    return Response.json(await tools.invoke(name, read.value, access.signal));
  });
}

async function readToolInput(request: GatewayRequest, access: GatewayAccess): Promise<unknown> {
  if (request.message.headers['content-encoding']) throw new ToolError('TOOL_INVALID_INPUT');
  return readJsonInput(request, access);
}

/** A tool call is described by what its grants are checked against, its resource fields and restricted arguments, and by nothing else it carries. */
function describeToolCall(tools: ToolSession, name: string, input: unknown): GatewayCall {
  const values = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const select = (fields: readonly string[]) => Object.fromEntries(fields.map(field => [field, values[field]]));
  const restricted = tools.grants.filter(grant => grant.tool === name).flatMap(grant => Object.keys(grant.arguments));
  return { tool: name, target: select(tools.tools.find(tool => tool.name === name)?.resourceFields ?? []), restrictedArguments: select(restricted) };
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
