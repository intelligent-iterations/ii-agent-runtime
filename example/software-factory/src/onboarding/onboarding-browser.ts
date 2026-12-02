import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { PRODUCT_NAME } from '../hub/hub-layout.js';

export interface BrowserSession {
  startUrl: string;
  manifest: Record<string, unknown>;
  code: Promise<string>;
  installation: Promise<number>;
  close(): Promise<void>;
}
const submitScript = 'document.forms[0].submit()';
const submitHash = createHash('sha256').update(submitScript).digest('base64');
const html = (value: string) => value.replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!);

/** GitHub rejects App names longer than 34 characters, so long organization names are cut to fit. */
export const appName = (organization: string) => `${PRODUCT_NAME} - ${organization}`.slice(0, 34).replace(/[\s-]+$/, '');

/**
 * What the App may do. Contents write includes read, which the hub's pull request token also needs: GitHub refuses to open
 * a pull request with 422 "not all refs are readable" when the token cannot read contents.
 */
export const APP_PERMISSIONS = { contents: 'write', issues: 'write', pull_requests: 'write', metadata: 'read' } as const;

/** Browser redirects terminate on loopback. */
export async function openOnboardingBrowser(organization: string, options: { timeoutMs?: number; port?: number } = {}): Promise<BrowserSession> {
  const { timeout, port } = validateBrowserOptions(organization, options);
  const callbacks = new OnboardingCallbacks(organization);
  const server = createServer((request, response) => callbacks.handle(request, response));
  server.maxHeadersCount = 30;
  server.requestTimeout = 10000;
  server.headersTimeout = 10000;
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Cannot open local callback');
  callbacks.bind(address.port);
  let closing: Promise<void> | undefined;
  const close = () => closing ??= new Promise<void>((resolve, reject) => {
    clearTimeout(timer);
    callbacks.rejectPending();
    server.closeAllConnections();
    server.close(error => error ? reject(error) : resolve());
  });
  const timer = setTimeout(() => { void close(); }, timeout);
  timer.unref();
  return { startUrl: callbacks.startUrl, manifest: callbacks.manifest, code: callbacks.code, installation: callbacks.installation, close };
}

function validateBrowserOptions(organization: string, { timeoutMs, port: requestedPort }: { timeoutMs?: number; port?: number }) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}$/.test(organization)) throw Error('Invalid organization');
  const timeout = timeoutMs ?? 15 * 60 * 1000;
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 55 * 60 * 1000) throw Error('Invalid onboarding timeout');
  return { timeout, port: onboardingPort(requestedPort ?? 0) };
}

function onboardingPort(port: number): number {
  // A fixed port lets a remote operator forward the loopback callback.
  if (!Number.isSafeInteger(port) || (port !== 0 && (port < 1024 || port > 65535))) throw Error('Invalid callback port');
  return port;
}

class OnboardingCallbacks {
  private readonly nonce = randomBytes(32).toString('hex');
  private readonly state = randomBytes(32).toString('hex');
  private readonly codeResult = Promise.withResolvers<string>();
  private readonly installResult = Promise.withResolvers<number>();
  private codeReceived = false;
  private installationReceived = false;
  private requests = 0;
  private base = '';
  manifest: Record<string, unknown> = {};

  constructor(private readonly organization: string) {
    // Either promise may reject while the caller is at a different step.
    void this.code.catch(() => {});
    void this.installation.catch(() => {});
  }

  get startUrl() { return `${this.base}/${this.nonce}/start`; }
  get code() { return this.codeResult.promise; }
  get installation() { return this.installResult.promise; }

  bind(port: number): void {
    this.base = `http://127.0.0.1:${port}`;
    this.manifest = {
      name: appName(this.organization), url: `https://github.com/${this.organization}`, public: false,
      redirect_url: `${this.base}/${this.nonce}/created`, setup_url: `${this.base}/${this.nonce}/installed`,
      hook_attributes: { url: `https://github.com/${this.organization}`, active: false },
      default_permissions: APP_PERMISSIONS,
      default_events: [], request_oauth_on_install: false,
    };
  }

  rejectPending(): void {
    this.codeResult.reject(Error('Onboarding session closed'));
    this.installResult.reject(Error('Onboarding session closed'));
  }

  handle(request: IncomingMessage, response: ServerResponse): void {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Content-Security-Policy', `default-src 'none'; form-action https://github.com; script-src 'sha256-${submitHash}'; frame-ancestors 'none'`);
    if (!this.validRequest(request)) return finish(response, 400, 'Invalid onboarding request.');
    const url = new URL(request.url ?? '/', this.base);
    switch (url.pathname) {
      case `/${this.nonce}/start`: return this.showAppForm(response);
      case `/${this.nonce}/created`: return this.receiveCode(url.searchParams, response);
      case `/${this.nonce}/installed`: return this.receiveInstallation(url.searchParams, response);
      default: finish(response, 404, 'Unknown onboarding session.');
    }
  }

  private validRequest(request: IncomingMessage): boolean {
    return ++this.requests <= 40 && request.method === 'GET' && request.headers.host === new URL(this.base).host &&
      request.socket.remoteAddress === '127.0.0.1' && (request.url?.length ?? 0) <= 2048;
  }

  private showAppForm(response: ServerResponse): void {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    response.write(`<!doctype html><meta charset="utf-8"><title>Connect GitHub</title><form method="post" action="https://github.com/organizations/${html(this.organization)}/settings/apps/new?state=${html(this.state)}"><input type="hidden" name="manifest" value="${html(JSON.stringify(this.manifest))}"><button>Continue to GitHub</button></form>`);
    response.end('<script>document.forms[0].submit()</script>');
  }

  private receiveCode(parameters: URLSearchParams, response: ServerResponse): void {
    const provided = Buffer.from(parameters.get('state') ?? '');
    const code = parameters.get('code') ?? '';
    if (this.codeReceived || provided.length !== this.state.length ||
      !timingSafeEqual(provided, Buffer.from(this.state)) || !/^[a-zA-Z0-9_-]{10,256}$/.test(code)) {
      return finish(response, 400, 'Invalid or expired callback.');
    }
    this.codeReceived = true;
    this.codeResult.resolve(code);
    finish(response, 200, 'App creation received. Return to the terminal to continue.');
  }

  private receiveInstallation(parameters: URLSearchParams, response: ServerResponse): void {
    const installationIdText = parameters.get('installation_id') ?? '';
    const id = Number(installationIdText);
    if (!this.codeReceived || this.installationReceived || !/^[1-9][0-9]*$/.test(installationIdText) ||
      !Number.isSafeInteger(id) || parameters.get('setup_action') !== 'install') {
      return finish(response, 400, 'Invalid or expired installation callback.');
    }
    this.installationReceived = true;
    this.installResult.resolve(id);
    finish(response, 200, 'Installation received. Return to the terminal for verification.');
  }
}

function finish(response: ServerResponse, status: number, message: string): void {
  response.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
  response.end(message);
}
