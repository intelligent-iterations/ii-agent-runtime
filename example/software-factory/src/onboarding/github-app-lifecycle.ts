import { setTimeout as sleep } from 'node:timers/promises';
import { getRecord, GitHubError, positiveId, record, type GitHubApi } from '../github/github-api.js';
import { appJwt } from '../github/github-app-auth.js';
import { PRODUCT_NAME } from '../hub/hub-layout.js';
import type { BrowserSession } from './onboarding-browser.js';
import type { Progress } from './onboarding-progress.js';

export const appSettingsUrl = (organization: string) => `https://github.com/organizations/${organization}/settings/apps`;

/** GitHub shows an App's key once and has no API to delete an App, so an App whose key is gone is deleted by the user. */
export async function removeApp({ organization, slug, why }: { organization: string; slug: string; why: string }, dependencies: {
  api: GitHubApi;
  open(url: string): Promise<void>;
  pause?(message: string): Promise<void>;
  progress: Progress;
}): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    const app = await dependencies.api.request('GET', `/apps/${slug}`);
    if (app.status === 404) break;
    if (app.status !== 200) throw new GitHubError('APP_LOOKUP', app.status);
    if (!dependencies.pause || attempt > 3) throw Error(`${why} Delete it at ${appSettingsUrl(organization)}/${slug}/advanced (Delete GitHub App), then rerun software-factory init.`);
    if (attempt === 1) {
      dependencies.progress.line(`${why} GitHub only shows an App's key once, so ${slug} has to be deleted before a new App is created.`);
      dependencies.progress.line('Opening its settings: choose Delete GitHub App at the bottom of the page.');
      await dependencies.open(`${appSettingsUrl(organization)}/${slug}/advanced`);
    } else dependencies.progress.line(`${slug} still exists in GitHub.`);
    await dependencies.pause('After deleting the App in GitHub, press Enter to continue: ');
  }
  dependencies.progress.line(`✓ ${slug} deleted`);
}

export async function createApp(organization: string, dependencies: {
  api: GitHubApi;
  browser(organization: string): Promise<BrowserSession>;
  open(url: string): Promise<void>;
  progress: Progress;
}) {
  const session = await dependencies.browser(organization);
  try {
    dependencies.progress.line(`\nOpening GitHub to create the ${PRODUCT_NAME} App (the identity agents use). Choose Create GitHub App.`);
    await dependencies.open(session.startUrl);
    const code = await session.code;
    const converted = await dependencies.api.request('POST', `/app-manifests/${encodeURIComponent(code)}/conversions`);
    if (converted.status !== 201) throw new GitHubError('APP_CREATION_UNCONFIRMED', converted.status);
    const app = record(converted.body);
    const owner = record(app.owner);
    if (owner.type !== 'Organization' || String(owner.login).toLowerCase() !== organization ||
      typeof app.pem !== 'string' || typeof app.slug !== 'string' || !/^[a-z0-9][a-z0-9-]{0,99}$/.test(app.slug)) throw new GitHubError('APP_CREATION_RESPONSE');
    const id = positiveId(app.id);
    appJwt(id, app.pem); // Validate signing material before anything depends on it.
    return { id, slug: app.slug, pem: app.pem, session };
  } catch (error) { await session.close(); throw error; }
}

/** The owner-visible installation inventory confirms the installation without the App key, which stays in the hub. */
export async function findInstallation(api: GitHubApi, organization: string, appId: number) {
  for (let page = 1; page <= 10; page++) {
    const response = await getRecord(api, `/orgs/${organization}/installations?per_page=100&page=${page}`);
    if (!Array.isArray(response.installations)) throw new GitHubError('INSTALLATION_INVENTORY');
    const found = response.installations.map(record).find(entry => entry.app_id === appId);
    if (found) return found;
    if (response.installations.length < 100) break;
  }
  return undefined;
}

export async function findInstallationsOf(api: GitHubApi, organization: string, appIds: number[]): Promise<string[]> {
  const response = await getRecord(api, `/orgs/${organization}/installations?per_page=100`);
  return (Array.isArray(response.installations) ? response.installations.map(record) : [])
    .filter(entry => appIds.includes(Number(entry.app_id))).map(entry => String(entry.app_slug));
}

/** A new App's pages can briefly 404 on github.com; wait up to about 30 seconds, then open the link regardless. */
export async function waitForAppPage(slug: string, report: (message: string) => void): Promise<void> {
  for (let attempt = 0; attempt < 15; attempt++) {
    const response = await fetch(`https://github.com/apps/${encodeURIComponent(slug)}`, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(5000) }).catch(() => undefined);
    if (response?.status === 200) return;
    if (attempt === 0) report('Waiting for GitHub to publish the new App...');
    await sleep(2000);
  }
}
