import { homedir } from 'node:os';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { createGitHubApi, getRecord, record, type GitHubApi } from '../github/github-api.js';
import { parseConfigurationFile } from '@intelligent-iterations/ii-agent-runtime/runtime';
import { connectionDirectory, openConnectionStore } from './connection-store.js';
import { openOnboardingBrowser } from './onboarding-browser.js';
import { defaultPolicy } from '../hub/default-hub-policy.js';
import { hubRecords } from './hub-connection.js';
import { connectHub } from './hub-onboarding.js';
import { commitHubFiles, ensureIssuesEnabled, ensureModelKey, ensureRuntimeReadKey, planHub } from './hub-setup.js';
import { HUB_FORM_PATH, packageSettings } from '../hub/hub-files.js';
import { selectHubPolicy } from './onboarding-policy.js';
import type { HubConnection } from './hub-connection.js';
import { waitForAppPage } from './github-app-lifecycle.js';
import { createProgress, type Progress } from './onboarding-progress.js';
import { ask, askKey, confirm, say, style } from './onboarding-terminal.js';
import { CURRENT_LAYOUT, hubLayout, PRODUCT_NAME } from '../hub/hub-layout.js';

/** `runtime.json` (or `.yaml`) in the organization's connection directory, when present. */
export function organizationDefaults(directory: string): string | undefined {
  return ['runtime.json', 'runtime.yaml', 'runtime.yml'].map(name => join(directory, name)).find(path => existsSync(path));
}

export interface InitOptions {
  organization?: string; directory?: string; hubRepository?: string; workerImage?: string; workerImageSigner?: string;
  runtimeRepository?: string; runtimeRevision?: string; runtimeConfig?: string;
  /** The runtime source is private: the hub reads it with a read-only deploy key, stored in its layout's secret. */
  privateRuntime?: boolean;
  printUrls?: boolean; callbackPort?: string;
}
export interface InitServices { ghCredential(): Promise<string>; openBrowser(url: string, printOnly: boolean): Promise<void> }

interface OnboardingSettings {
  interactive: boolean;
  port: number;
  runtimeSource: { repository: string; revision: string };
  options: InitOptions;
}

export async function runInit(initOptions: InitOptions, services: InitServices): Promise<void> {
  const settings = readSettings(initOptions);
  const progress = createProgress(process.stdout, { color: style.enabled });
  const api = createGitHubApi({ credential: services.ghCredential, maxRequests: 1000 });
  console.log(`${style.bold(`Welcome to ${PRODUCT_NAME}.`)}\n`);
  const user = await getRecord(api, '/user');
  if (typeof user.login !== 'string' || !/^[a-zA-Z0-9-]+$/.test(user.login)) throw Error('Could not verify GitHub identity');
  say(`✓ GitHub CLI signed in as ${user.login}`);
  const organization = await selectOrganization(api, initOptions.organization);
  say(`✓ Organization: ${organization}\n`);

  const store = openConnectionStore(initOptions.directory ?? connectionDirectory(homedir(), organization));
  try {
    const runtime = loadRuntimeDefaults(store.directory, initOptions.runtimeConfig);
    const connection = await openHubConnection({ settings, organization, services, api, store, progress });
    await configureHub({ settings, connection, progress, api, runtime });
    showHub(connection);
  } finally {
    store.close();
  }
}

function readSettings(initOptions: InitOptions): OnboardingSettings {
  const interactive = process.stdin.isTTY === true && process.stdout.isTTY === true;
  if (!interactive && !initOptions.organization) throw Error('Onboarding requires an interactive terminal, or --organization.');
  if (initOptions.callbackPort !== undefined && !/^[1-9][0-9]{3,4}$/.test(initOptions.callbackPort)) throw Error('Invalid callback port');
  if (!initOptions.runtimeRepository || !initOptions.runtimeRevision)
    throw Error('The runtime source is required; run example/software-factory/onboard.sh from a checkout, or pass --runtime-repository and --runtime-revision.');
  const port = initOptions.callbackPort === undefined ? 0 : Number(initOptions.callbackPort);
  return { interactive, port, runtimeSource: { repository: initOptions.runtimeRepository, revision: initOptions.runtimeRevision }, options: initOptions };
}

async function selectOrganization(api: GitHubApi, requested: string | undefined): Promise<string> {
  const organization = requested || await chooseOrganization(await ownedOrganizations(api));
  if (!/^[a-zA-Z0-9][a-zA-Z0-9-]*$/.test(organization)) throw Error('Invalid organization');
  return organization.toLowerCase();
}

async function ownedOrganizations(api: GitHubApi): Promise<string[]> {
  const response = await api.request('GET', '/user/memberships/orgs?state=active&per_page=100');
  if (response.status !== 200 || !Array.isArray(response.body))
    throw Error('Could not list your organizations. Run: gh auth refresh -h github.com -s read:org');
  const organizations: string[] = [];
  for (const entry of response.body) {
    const login = record(record(entry).organization).login;
    if (record(entry).role === 'admin' && typeof login === 'string' && /^[a-zA-Z0-9-]+$/.test(login)) organizations.push(login);
  }
  return organizations;
}

async function chooseOrganization(organizations: string[]): Promise<string> {
  if (!organizations.length) throw Error(`${PRODUCT_NAME} needs an organization you own; your GitHub account owns none.`);
  if (organizations.length === 1) return organizations[0]!;
  say('\nOrganizations you own:');
  organizations.forEach((name, index) => say(`  ${index + 1}. ${name}`));
  for (;;) {
    const organization = organizations[Number((await ask('? GitHub organization (number): ')).trim()) - 1];
    if (organization) return organization;
    say(`✗ Enter a number from 1 to ${organizations.length}.`);
  }
}

function loadRuntimeDefaults(directory: string, runtimeConfig: string | undefined): Record<string, any> {
  const defaults = runtimeConfig ?? organizationDefaults(directory);
  if (defaults && !runtimeConfig) say(`Using this organization's agent defaults from ${defaults}`);
  return (defaults ? parseConfigurationFile(defaults) : defaultPolicy()) as Record<string, any>;
}

function openHubConnection({ settings, organization, services, api, store, progress }: {
  settings: OnboardingSettings; organization: string; services: InitServices;
  api: GitHubApi; store: ReturnType<typeof openConnectionStore>; progress: Progress;
}): Promise<HubConnection> {
  const { interactive, port, options } = settings;
  const prompts = interactive ? { pause: async (message: string) => { await ask(message); }, confirm: (question: string) => confirm(question) } : {};
  return connectHub({ organization, hubName: options.hubRepository ?? CURRENT_LAYOUT.defaultHubRepository }, {
    api, records: hubRecords(store.directory), legacy: { load: () => store.load(), reset: () => store.reset() }, progress,
    waitForAppPage: slug => waitForAppPage(slug, say), browser: name => openOnboardingBrowser(name, { port }),
    open: url => services.openBrowser(url, options.printUrls === true), ...prompts,
  });
}

async function configureHub({ settings, connection, progress, api, runtime }: {
  settings: OnboardingSettings; connection: HubConnection; progress: Progress; api: GitHubApi; runtime: Record<string, any>;
}): Promise<void> {
  const hub = connection.hub!;
  const layout = hubLayout(connection.layout);
  const { options, interactive, runtimeSource } = settings;
  say('');
  await ensureModelKey(api, hub.repository, { progress,
    ...(interactive ? { askKey, confirm: (question: string) => confirm(question) } : {}),
    ...(process.env.OPENAI_API_KEY ? { environmentKey: process.env.OPENAI_API_KEY } : {}) });
  const source = { ...runtimeSource, ...(options.privateRuntime ? { readSshKeySecret: layout.runtimeKeySecret } : {}) };
  if (options.privateRuntime) await ensureRuntimeReadKey(api, { runtimeRepository: source.repository, hub: hub.repository, layout }, progress);
  const selected = await selectHubPolicy(api, { connection, runtime, interactive,
    ...(options.workerImage !== undefined ? { workerImage: options.workerImage } : {}),
    ...(options.workerImageSigner !== undefined ? { workerImageSigner: options.workerImageSigner } : {}) });
  const image = String(selected.policy.environment.image);
  const registryLogin = image.startsWith(`ghcr.io/${connection.organization}/`);
  const plan = planHub(connection, { runtime, source, registryLogin, policy: JSON.stringify(selected.policy, null, 2) + '\n' });
  if (registryLogin) await reportPackageAccess(api, connection, image);
  await writeHubConfiguration({ connection, progress, files: plan.files, writePolicy: selected.write }, api);
}

async function writeHubConfiguration({ connection, progress, files, writePolicy }: {
  connection: HubConnection; progress: Progress; files: ReturnType<typeof planHub>['files']; writePolicy: boolean;
}, api: GitHubApi): Promise<void> {
  const hub = connection.hub!;
  const { policyPath } = hubLayout(connection.layout);
  const task = progress.task(`Writing the hub configuration to ${hub.repository}`);
  await ensureIssuesEnabled(api, hub.repository);
  const message = writePolicy ? `Configure ${PRODUCT_NAME} limits` : `Configure ${PRODUCT_NAME}`;
  const changed = await commitHubFiles(api, { repository: hub.repository, branch: hub.branch, files, message, createOnly: path => path === policyPath && !writePolicy });
  task.done(changed ? `Hub configured: ${hub.repository}` : 'Hub configuration is already up to date');
}

async function reportPackageAccess(api: GitHubApi, connection: HubConnection, image: string): Promise<void> {
  // A private package requires its owner to grant the hub Actions access in GitHub.
  const name = /^ghcr\.io\/[^/]+\/([^@:]+)/.exec(image)?.[1] ?? '';
  const pkg = await api.request('GET', `/orgs/${connection.organization}/packages/container/${encodeURIComponent(name)}`);
  if (pkg.status === 200 && record(pkg.body).visibility !== 'public') {
    say(`! The worker image ${name} is a private package. Give ${connection.hub!.repository} Read access under Manage Actions access at ${packageSettings(image)}, or agents cannot start.`);
  } else if (pkg.status === 404) {
    say(`! The worker image ${image} was not found in ${connection.organization}'s packages; build it from example/software-factory/worker-image/Dockerfile and pass --worker-image.`);
  }
}

function showHub(connection: HubConnection): void {
  const hub = connection.hub!;
  const { policyPath } = hubLayout(connection.layout);
  console.log(`\n${style.bold(style.green(`${PRODUCT_NAME} is set up.`))}`);
  say(`  Ask for work: https://github.com/${hub.repository}/issues/new?template=${HUB_FORM_PATH.split('/').pop()}`);
  say('  Name a repository and describe the task. The agent replies on the issue and pushes a task branch in that repository.');
  say(`  Runs appear in https://github.com/${hub.repository}/actions. Change limits by rerunning example/software-factory/onboard.sh, or edit ${policyPath} in the hub.`);
}
