import { uploadGitHubSecret } from './github-secrets.js';
import { GitHubError, positiveId, record, type GitHubApi } from '../github/github-api.js';
import type { BrowserSession } from './onboarding-browser.js';
import { appSettingsUrl, createApp, findInstallation, findInstallationsOf, removeApp } from './github-app-lifecycle.js';
import { ensureHub, verifyHubAccess } from './hub-repository.js';
import type { FactoryConnection } from './connection-store.js';
import { reached, type HubConnection, type HubRecords } from './hub-connection.js';
import { explain, preflight } from './onboarding-checks.js';
import type { Progress } from './onboarding-progress.js';
import { CURRENT_LAYOUT, hubLayout, PRODUCT_NAME } from '../hub/hub-layout.js';

export interface HubOnboardingDependencies {
  api: GitHubApi;
  records: HubRecords;
  /** The per-repository connection written by earlier versions, which the hub replaces. */
  legacy?: { load(): FactoryConnection | undefined; reset(): void };
  browser(organization: string): Promise<BrowserSession>;
  open(url: string): Promise<void>;
  waitForAppPage?(slug: string): Promise<void>;
  pause?(message: string): Promise<void>;
  confirm?(question: string): Promise<boolean>;
  progress: Progress;
}
export interface HubOnboardingInput { organization: string; hubName: string }

/** Creates or resumes the hub and its App. The hub's files are written afterwards by setupHub. */
export async function connectHub(onboardingRequest: HubOnboardingInput, dependencies: HubOnboardingDependencies): Promise<HubConnection> {
  const organization = onboardingRequest.organization.toLowerCase();
  const restored = await restoreConnection(organization, dependencies);
  let connection = await prepareHub(restored, onboardingRequest.hubName, dependencies);
  let session: BrowserSession | undefined;
  try {
    if (!reached(connection, 'app-created')) {
      connection = { ...connection, phase: 'app-creation-started' };
      dependencies.records.save(connection);
      const created = await createApp(organization, dependencies);
      session = created.session;
      connection = await saveCreatedApp(connection, created, dependencies);
    }
    return await connectInstallation(connection, dependencies, session);
  } finally {
    await session?.close();
  }
}

async function restoreConnection(organization: string, dependencies: HubOnboardingDependencies): Promise<HubConnection> {
  const connection = dependencies.records.load();
  if (connection && connection.organization !== organization) {
    throw Error('Existing connection belongs to a different organization; use a separate connection directory');
  }
  if (!connection) {
    await migrateLegacyConnection(organization, dependencies);
    return { schemaVersion: 2, organization, phase: 'started', layout: CURRENT_LAYOUT.name };
  }
  // The App key is kept in memory until it is saved to the hub.
  if (connection.phase === 'app-creation-started' || connection.phase === 'app-created') {
    await recoverInterruptedApp(connection, dependencies);
    const resumed: HubConnection = { ...connection, phase: 'hub-ready' };
    delete resumed.app;
    return resumed;
  }
  return connection;
}

async function migrateLegacyConnection(organization: string, dependencies: HubOnboardingDependencies): Promise<void> {
  const legacy = dependencies.legacy?.load();
  if (legacy?.appSlug) {
    await removeApp({
      organization,
      slug: legacy.appSlug,
      why: `${organization} was set up with the earlier design, which stored the App key in every repository. That App's key cannot be moved to the hub.`,
    }, dependencies);
    await removeLegacySecrets(dependencies.api, legacy, dependencies.progress);
  }
  if (legacy) dependencies.legacy!.reset();
}

async function recoverInterruptedApp(connection: HubConnection, dependencies: HubOnboardingDependencies): Promise<void> {
  const { app, organization } = connection;
  if (app) {
    await removeApp({
      organization,
      slug: app.slug,
      why: `A previous run stopped after creating ${app.slug}, before its key was saved.`,
    }, dependencies);
    return;
  }
  const accepted = await dependencies.confirm?.(
    `A previous run was interrupted while creating the App. If ${appSettingsUrl(organization)} lists an unfinished ${PRODUCT_NAME} App, delete it first. Continue?`,
  );
  if (!accepted) throw Error(`Onboarding was interrupted during App creation; delete any unfinished ${PRODUCT_NAME} App, then rerun.`);
}

async function prepareHub(connection: HubConnection, name: string, dependencies: HubOnboardingDependencies): Promise<HubConnection> {
  const { organization } = connection;
  const { api, records, progress } = dependencies;
  const account = await preflight(api, organization);
  if (!account.owner) throw Error(`Creating the hub repository and its GitHub App needs an owner of ${organization}.`);
  if (!reached(connection, 'hub-ready')) {
    const { hub, recordedApps, layout } = await ensureHub(api, { organization, name }, progress);
    const live = recordedApps.length ? await findInstallationsOf(api, organization, recordedApps) : [];
    if (live.length) throw Error(`${hub.repository} was set up from another machine, or by a run whose local state is gone, and its Apps are still installed (${live.join(', ')}). Rerun example/software-factory/onboard.sh on that machine, or delete those Apps at ${appSettingsUrl(organization)} and rerun here.`);
    connection = { ...connection, hub, layout: layout.name, phase: 'hub-ready' };
    records.save(connection);
  }
  await verifyHubAccess(api, {
    organization,
    hub: connection.hub!.repository,
    layout: hubLayout(connection.layout),
  });
  for (const name of records.removeLocalKeys()) progress.line(`✓ Removed ${name}, a key file an earlier build kept on this machine`);
  return connection;
}

async function saveCreatedApp(connection: HubConnection, created: Awaited<ReturnType<typeof createApp>>,
  { api, records, progress }: HubOnboardingDependencies): Promise<HubConnection> {
  const repository = connection.hub!.repository;
  const app = { id: created.id, slug: created.slug };
  const appCreated: HubConnection = { ...connection, app, phase: 'app-created' };
  records.save(appCreated);
  const task = progress.task(`Saving the App key in ${repository}`);
  await explain(() => uploadGitHubSecret(api, { kind: 'repository', repository }, {
    name: hubLayout(connection.layout).appKeySecret,
    value: created.pem,
    replace: true,
  }), `Could not store Actions secrets in ${repository}. Your GitHub CLI login needs the repo scope.`);
  const appStored: HubConnection = { ...appCreated, phase: 'app-stored' };
  records.save(appStored);
  task.done(`Created the App ${created.slug}; its key is stored only in ${repository}`);
  return appStored;
}

async function connectInstallation(connection: HubConnection, dependencies: HubOnboardingDependencies,
  session: BrowserSession | undefined): Promise<HubConnection> {
  const { organization, app, legacyTrigger } = connection;
  const { records, progress } = dependencies;
  const installation = await verifiedInstallation(connection, dependencies, session);
  const permissions = record(installation.permissions ?? {});
  const scope = installation.repository_selection === 'all' ? 'all repositories' : 'the repositories you selected';
  if (permissions.pull_requests !== 'write') {
    progress.line(`! ${app!.slug} cannot open pull requests yet. Add "Pull requests: Read and write" at ${appSettingsUrl(organization)}/${app!.slug}/permissions, then accept the change at https://github.com/organizations/${organization}/settings/installations/${installation.id}. Until then each run links a ready-to-open pull request.`);
  }
  const connected: HubConnection = {
    ...connection,
    app: { ...app!, installationId: positiveId(installation.id) },
    phase: 'connected',
  };
  records.save(connected);
  progress.line(`✓ ${app!.slug} is installed on ${scope}`);
  if (legacyTrigger) progress.line(`! ${legacyTrigger.slug}, a trigger App from an earlier build, is no longer used. Delete it at ${appSettingsUrl(organization)}/${legacyTrigger.slug}/advanced.`);
  return connected;
}

async function verifiedInstallation(connection: HubConnection, dependencies: HubOnboardingDependencies, session: BrowserSession | undefined) {
  const { organization } = connection;
  const { id, slug } = connection.app!;
  let installation = await findInstallation(dependencies.api, organization, id);
  if (!installation) {
    await askToInstallApp(slug, dependencies, session);
    installation = await findInstallation(dependencies.api, organization, id);
    if (!installation) throw Error(`${slug} is not installed yet. Install it at https://github.com/apps/${slug}/installations/new, then rerun.`);
  }
  const permissions = record(installation.permissions ?? {});
  const account = record(installation.account);
  if (installation.suspended_at !== null || String(account.login).toLowerCase() !== organization ||
    permissions.contents !== 'write' || permissions.issues !== 'write') {
    throw Error(`${slug} is suspended or lacks contents and issues write access; restore it in the organization's installed Apps, then rerun.`);
  }
  return installation;
}

async function askToInstallApp(slug: string, dependencies: HubOnboardingDependencies, session: BrowserSession | undefined): Promise<void> {
  dependencies.progress.line('\nInstall the App on the repositories agents may change. "All repositories" is simplest; you can narrow it later in GitHub.');
  await dependencies.waitForAppPage?.(slug);
  await dependencies.open(`https://github.com/apps/${slug}/installations/new`);
  if (session) await session.installation;
  else if (dependencies.pause) await dependencies.pause('After installing the App in GitHub, press Enter to continue: ');
  else throw Error('Rerun interactively to install the App');
}

/**
 * The earlier design stored its App key in each destination; that secret is the Factory's own and is deleted.
 * OPENAI_API_KEY may be the user's own secret, so it is only reported.
 */
async function removeLegacySecrets(api: GitHubApi, legacy: FactoryConnection, progress: Progress): Promise<void> {
  const roots = legacy.secretScope === 'organization' ? [`/orgs/${legacy.organization}`] : legacy.repositories.map(repo => `/repos/${repo.name}`);
  const task = progress.task('Removing the earlier design\'s App key secrets', roots.length);
  const remaining: string[] = [];
  for (const root of roots) {
    if (legacy.privateKeySecret) {
      const removed = await api.request('DELETE', `${root}/actions/secrets/${legacy.privateKeySecret}`);
      if (![204, 404].includes(removed.status)) throw new GitHubError('LEGACY_SECRET_DELETE', removed.status);
    }
    if ((await api.request('GET', `${root}/actions/secrets/OPENAI_API_KEY`)).status === 200) remaining.push(root.replace(/^\/(repos|orgs)\//, ''));
    task.tick(root.replace(/^\/(repos|orgs)\//, ''));
  }
  task.done(`Removed the earlier App key secret from ${roots.length} ${legacy.secretScope === 'organization' ? 'organization' : 'repositories'}`);
  if (remaining.length) progress.line(`! OPENAI_API_KEY is still stored in ${remaining.join(', ')}. ${PRODUCT_NAME} now keeps it in the hub only; delete those copies unless something else uses them.`);
}
