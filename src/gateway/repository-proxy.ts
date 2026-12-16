import { ToolError } from '../permissions/tool-session.js';
import type { GatewayCall } from './gateway-call-recorder.js';
import { MAX_GATEWAY_BYTES, readGatewayBody, type GatewayRequest } from './gateway-http.js';

/** Authorization for one repository, held by the gateway and used for provider requests. */
export interface RepositoryGrant {
  repository: string;
  token: string;
  permissions: Record<string, string>;
  repositoryId: number;
  expiresAt: string;
}

type Route = { kind: string; repository: string; suffix: string };
type RepositoryProxy = {
  grants: ReadonlyMap<string, RepositoryGrant>;
  deniedRequests: ReadonlySet<string>;
  fetch: typeof fetch;
  signal: AbortSignal;
  countBytes(size: number): number;
};

export async function forwardRepositoryRequest(request: GatewayRequest, proxy: RepositoryProxy): Promise<Response> {
  const route = repositoryRoute(request.url);
  const grant = authorizeRepositoryRequest(request, route, proxy);
  const payload = await readGatewayBody(request.message, 16_777_216);
  if (proxy.countBytes(payload.length) > MAX_GATEWAY_BYTES) throw Error('Transfer limit');
  const { kind, repository, suffix } = route;
  const destination = kind === 'git' ? `https://github.com/${repository}.git${suffix}${request.url.search}` :
    `https://api.github.com/repos/${repository}${suffix}${request.url.search}`;
  return proxy.fetch(destination, {
    method: request.method, headers: repositoryHeaders(request, route, grant), redirect: 'error',
    signal: AbortSignal.any([proxy.signal, AbortSignal.timeout(120000)]),
    ...(payload.length ? { body: new Uint8Array(payload) } : {}),
  });
}

/** What a repository request asks for: reading or writing which repository, and through which request. */
export function describeRepositoryRequest(request: GatewayRequest): GatewayCall | undefined {
  const route = matchRoute(request.url);
  if (!route) return undefined;
  const { kind, repository, suffix } = route;
  const writes = kind === 'git' ? pushes(request, suffix) : request.method !== 'GET';
  // The repository goes last: the console labels a call with its tool and its last target field.
  return { tool: writes ? 'writeRepository' : 'readRepository',
    target: { request: kind === 'git' ? `git ${writes ? 'push' : 'fetch'}` : `${request.method} ${suffix || '/'}`, repository } };
}

function repositoryRoute(url: URL): Route {
  const route = matchRoute(url);
  if (!route) throw Error('Unsupported route');
  return route;
}

function matchRoute(url: URL): Route | undefined {
  const match = /^\/(git|github)\/([a-zA-Z0-9-]+)\/([a-zA-Z0-9_.-]+)(\/.*)?$/.exec(url.pathname);
  if (!match) return undefined;
  const kind = match[1]!;
  const name = kind === 'git' ? match[3]!.replace(/\.git$/, '') : match[3]!;
  return { kind, repository: `${match[2]}/${name}`.toLowerCase(), suffix: match[4] ?? '' };
}

function authorizeRepositoryRequest(request: GatewayRequest, route: Route, proxy: RepositoryProxy): RepositoryGrant {
  const { method, url } = request;
  const { kind, repository, suffix } = route;
  if (kind === 'github' && proxy.deniedRequests.has(`${method} /github/${repository}${suffix}`)) throw new ToolError('TOOL_DENIED');
  const grant = proxy.grants.get(repository);
  if (!grant || Date.parse(grant.expiresAt) <= Date.now() + 10000) throw new ToolError('TOOL_DENIED');
  if (kind === 'git') verifyGitRequest(request, suffix, grant);
  else if (!['GET', 'POST', 'PATCH', 'PUT', 'DELETE'].includes(method) || !suffix) throw Error('Unsupported repository request');
  return grant;
}

function verifyGitRequest({ method, url }: GatewayRequest, suffix: string, grant: RepositoryGrant): void {
  const supported = method === 'GET' && suffix === '/info/refs' && ['?service=git-upload-pack', '?service=git-receive-pack'].includes(url.search) ||
    method === 'POST' && ['/git-upload-pack', '/git-receive-pack'].includes(suffix) && !url.search;
  if (!supported) throw Error('Unsupported Git request');
  if (pushes({ url }, suffix) && grant.permissions.contents !== 'write') throw new ToolError('TOOL_DENIED');
}

function pushes({ url }: Pick<GatewayRequest, 'url'>, suffix: string): boolean {
  return suffix === '/git-receive-pack' || url.search.includes('git-receive-pack');
}

function repositoryHeaders({ message }: GatewayRequest, { kind }: Route, grant: RepositoryGrant): Record<string, string> {
  const headers: Record<string, string> = {
    authorization: kind === 'git' ? `Basic ${Buffer.from(`x-access-token:${grant.token}`).toString('base64')}` : `Bearer ${grant.token}`,
    accept: kind === 'git' ? '*/*' : 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
  };
  for (const name of ['content-type', 'content-encoding', 'git-protocol']) {
    if (message.headers[name]) headers[name] = String(message.headers[name]);
  }
  return headers;
}
