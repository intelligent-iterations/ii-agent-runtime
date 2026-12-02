import { createPrivateKey, createSign } from 'node:crypto';
import { canonicalJson } from '@intelligent-iterations/ii-agent-runtime/runtime';
import { createGitHubApi, getRecord, GitHubError, positiveId, record, type GitHubApi } from './github-api.js';

export type RepositoryPermissions = Partial<Record<'contents' | 'issues' | 'pull_requests', 'read' | 'write'>>;
export interface InstallationToken {
  token: string;
  repository: string;
  repositoryId: number;
  expiresAt: string;
  permissions: RepositoryPermissions;
}
export function appJwt(appId: number, pem: string, now = Date.now()): string {
  positiveId(appId);
  if (!Number.isSafeInteger(now) || !pem || Buffer.byteLength(pem) > 32768) throw new GitHubError('APP_CREDENTIAL');
  try {
    const key = createPrivateKey(pem);
    if (key.asymmetricKeyType !== 'rsa') throw new GitHubError('APP_KEY_TYPE');
    const header = Buffer.from('{"alg":"RS256","typ":"JWT"}').toString('base64url');
    const payload = Buffer.from(JSON.stringify({ iat: Math.floor(now / 1000) - 30, exp: Math.floor(now / 1000) + 540, iss: appId })).toString('base64url');
    const signed = `${header}.${payload}`;
    return `${signed}.${createSign('RSA-SHA256').update(signed).sign(key).toString('base64url')}`;
  } catch { throw new GitHubError('APP_CREDENTIAL'); }
}

interface InstallationIssuerOptions {
  appId: number; installationId: number; owner: string; requireAppOwner?: boolean; privateKey: () => string;
  fetch?: typeof fetch; now?: () => number;
}
interface IssuanceRequest { repository: string; permissions: RepositoryPermissions }

/** Keep the App key in the trusted process and issue scoped installation tokens. */
export function createInstallationIssuer(issuerOptions: InstallationIssuerOptions) {
  positiveId(issuerOptions.appId);
  positiveId(issuerOptions.installationId);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9-]*$/.test(issuerOptions.owner)) throw new GitHubError('OWNER');
  const issuer = new InstallationIssuer(issuerOptions);
  return {
    issue: (repository: string, permissions: RepositoryPermissions) => issuer.issue({ repository, permissions }),
    revoke: (token: string) => issuer.revoke(token),
    close: () => issuer.close(),
    verifyInstallation: () => issuer.verifyInstallation(),
  };
}

class InstallationIssuer {
  private readonly owner: string;
  private readonly now: () => number;
  private readonly api: GitHubApi;
  private readonly issued = new Set<string>();

  constructor(private readonly options: InstallationIssuerOptions) {
    this.owner = options.owner.toLowerCase();
    const clock = options.now ?? Date.now;
    this.now = () => clock();
    this.api = createGitHubApi({ credential: () => appJwt(options.appId, options.privateKey(), this.now()),
      ...(options.fetch ? { fetch: options.fetch } : {}), maxRequests: 100 });
  }

  async issue(request: IssuanceRequest): Promise<InstallationToken> {
    this.assertScope(request);
    await this.verifyInstallation();
    const response = await this.api.request('POST', `/app/installations/${this.options.installationId}/access_tokens`,
      { repositories: [request.repository.split('/')[1]], permissions: request.permissions });
    if (response.status !== 201) throw new GitHubError('ISSUANCE', response.status);
    const value = record(response.body);
    const token = returnedToken(value.token);
    this.issued.add(token);
    try {
      const held = this.verifyScope(value, request);
      return { token, ...held };
    } catch (error) {
      // Revoke a returned token even when validation fails.
      await this.revoke(token);
      throw error;
    }
  }

  async revoke(token: string): Promise<void> {
    const scoped = createGitHubApi({ credential: () => token, ...(this.options.fetch ? { fetch: this.options.fetch } : {}), maxRequests: 1 });
    const response = await scoped.request('DELETE', '/installation/token');
    if (response.status !== 204) throw new GitHubError('REVOCATION_UNCONFIRMED', response.status);
    this.issued.delete(token);
  }

  async close(): Promise<void> {
    const outcomes = await Promise.allSettled([...this.issued].map(token => this.revoke(token)));
    if (outcomes.some(result => result.status === 'rejected')) throw new GitHubError('REVOCATION_UNCONFIRMED');
  }

  async verifyInstallation(): Promise<void> {
    const app = await getRecord(this.api, '/app');
    if (app.id !== this.options.appId) throw new GitHubError('APP_IDENTITY');
    if (this.options.requireAppOwner && String(record(app.owner).login).toLowerCase() !== this.owner) throw new GitHubError('APP_OWNER');
    const installation = await getRecord(this.api, `/app/installations/${this.options.installationId}`);
    if (!matchesInstallation(installation, this.options, this.owner)) throw new GitHubError('INSTALLATION');
  }

  private assertScope({ repository, permissions }: IssuanceRequest): void {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9-]*\/[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(repository)
        || repository.split('/')[0]!.toLowerCase() !== this.owner) throw new GitHubError('REPOSITORY');
    if (!Object.keys(permissions).length || Object.entries(permissions).some(([name, level]) =>
      !['contents', 'issues', 'pull_requests'].includes(name) || !['read', 'write'].includes(level))) throw new GitHubError('PERMISSIONS');
  }

  private verifyScope(scopeResponse: Record<string, unknown>, { repository, permissions }: IssuanceRequest): Omit<InstallationToken, 'token'> {
    const actual = record(scopeResponse.permissions);
    if (actual.metadata === 'read') delete actual.metadata;
    const repositories = scopeResponse.repositories;
    if (!Array.isArray(repositories) || repositories.length !== 1 || canonicalJson(actual) !== canonicalJson(permissions))
      throw new GitHubError('TOKEN_SCOPE');
    const selected = record(repositories[0]);
    if (String(selected.full_name).toLowerCase() !== repository.toLowerCase()) throw new GitHubError('TOKEN_REPOSITORY');
    const expires = Date.parse(String(scopeResponse.expires_at));
    if (!Number.isFinite(expires) || expires <= this.now() + 60_000 || expires > this.now() + 3_660_000)
      throw new GitHubError('TOKEN_EXPIRY');
    return { repository: repository.toLowerCase(), repositoryId: positiveId(selected.id),
      expiresAt: new Date(expires).toISOString(), permissions: structuredClone(permissions) };
  }
}

function matchesInstallation(installation: Record<string, unknown>, issuerOptions: InstallationIssuerOptions, owner: string): boolean {
  const account = record(installation.account);
  return installation.id === issuerOptions.installationId && installation.app_id === issuerOptions.appId && installation.suspended_at === null
    && ['Organization', 'User'].includes(String(account.type)) && String(account.login).toLowerCase() === owner
    && ['all', 'selected'].includes(String(installation.repository_selection));
}

function returnedToken(tokenResponse: unknown): string {
  if (typeof tokenResponse !== 'string' || !tokenResponse.length || tokenResponse.length > 16_384) throw new GitHubError('TOKEN');
  return tokenResponse;
}
