import { readdirSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigurationError } from '../configuration/runtime-configuration.js';
import { interpretRun, runTimeline } from './run-events.js';
import { createWorkspaceIndex, type WorkspaceIndex } from './workspace-index.js';
import type { WorkspaceLocations } from './workspace-sources.js';

export interface ConsoleOptions {
  locations: WorkspaceLocations;
  port?: number;
}

export interface RunningConsole {
  url: string;
  close(): Promise<void>;
}

const host = '127.0.0.1';
const uiDirectory = fileURLToPath(new URL('../../console/', import.meta.url));
const contentTypes: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };

/** A local, single-user, read-only console. It binds to loopback, answers only its own origin, writes nothing and never resolves credentials. */
export function startConsole(options: ConsoleOptions): Promise<RunningConsole> {
  const state = { authority: '' };
  const assets = uiAssets();
  const index = createWorkspaceIndex(options.locations);
  const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, (request, response) => {
    void route(request, response, { state, assets, index }).catch(error => sendJson(response, 500, { error: publicMessage(error) }));
  });
  return new Promise((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, host, () => {
      const address = server.address();
      state.authority = `${host}:${typeof address === 'object' && address ? address.port : 0}`;
      resolvePromise({ url: `http://${state.authority}/`, close: () => closeServer(server) });
    });
  });
}

interface RouteContext {
  state: { authority: string };
  assets: Map<string, string>;
  index: WorkspaceIndex;
}

async function route(request: IncomingMessage, response: ServerResponse, context: RouteContext): Promise<void> {
  securityHeaders(response);
  if (request.headers.host !== context.state.authority) return sendJson(response, 403, { error: 'Open the console at the address it printed.' });
  const path = new URL(request.url ?? '/', `http://${context.state.authority}`).pathname;
  if (request.method === 'GET') return getRoute(path, request, response, context);
  response.setHeader('Allow', 'GET');
  return sendJson(response, 405, { error: 'The console is read-only.' });
}

function getRoute(path: string, request: IncomingMessage, response: ServerResponse, context: RouteContext): void {
  if (path === '/api/workspace') return workspaceRoute(request, response, context);
  if (path.startsWith('/api/runs/')) return runRoute(decodeURIComponent(path.slice('/api/runs/'.length)), response, context);
  if (path.startsWith('/api/')) return sendJson(response, 404, { error: 'Not found.' });
  const asset = context.assets.get(path === '/' || !extname(path) ? '/index.html' : path);
  if (!asset) return sendJson(response, 404, { error: 'Not found.' });
  const content = readFileSync(asset);
  response.writeHead(200, { 'Content-Type': `${contentTypes[extname(asset)]}; charset=utf-8` }).end(content);
}

/**
 * The workspace snapshot, versioned. The version is its ETag: a client that sends it back in If-None-Match gets
 * 304 Not Modified, so polling an unchanged workspace costs one walk of the folders and no file contents.
 */
function workspaceRoute(request: IncomingMessage, response: ServerResponse, context: RouteContext): void {
  const { version, json } = context.index.current();
  const etag = `"${version}"`;
  response.setHeader('ETag', etag);
  if (request.headers['if-none-match'] === etag) { response.writeHead(304).end(); return; }
  response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(json);
}

function runRoute(id: string, response: ServerResponse, context: RouteContext): void {
  const found = context.index.readRun(id);
  if (!found) return sendJson(response, 404, { error: 'Run unavailable.' });
  const { directory, record } = found;
  sendJson(response, 200, { run: record.run, source: directory, insight: interpretRun(record), ...runTimeline(record),
    integrity: { unreadableEvents: record.unreadableEvents ?? 0, droppedEvents: record.run.droppedEvents ?? 0 } });
}

/** Only files shipped in the console folder are served; the list is fixed at start-up. */
function uiAssets(): Map<string, string> {
  const assets = new Map<string, string>();
  const walk = (directory: string, prefix: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(join(directory, entry.name), `${prefix}${entry.name}/`);
      else if (entry.isFile() && contentTypes[extname(entry.name)]) assets.set(`/${prefix}${entry.name}`, join(directory, entry.name));
    }
  };
  walk(uiDirectory, '');
  return assets;
}

function securityHeaders(response: ServerResponse): void {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('Content-Security-Policy',
    "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'none'");
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(value));
}

function publicMessage(error: unknown): string {
  return error instanceof ConfigurationError ? error.message : 'The console could not complete the request.';
}

function closeServer(server: Server): Promise<void> {
  return new Promise(resolvePromise => { server.closeAllConnections(); server.close(() => resolvePromise()); });
}
