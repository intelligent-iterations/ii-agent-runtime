import { getRecord, GitHubError, positiveId, record, type GitHubApi } from '../github/github-api.js';
import { CURRENT_LAYOUT, HUB_LAYOUTS, PRODUCT_NAME, type HubLayout } from '../hub/hub-layout.js';
import type { Progress } from './onboarding-progress.js';

/**
 * Anyone who can push to the hub can run a workflow that reads its secrets, so only admins may write to it and it may
 * hold no workflow but its own. Checked on every onboarding run; reading these settings needs an owner's token, which
 * the hub's own launches do not have.
 */
export async function verifyHubAccess(api: GitHubApi, { organization, hub, layout }: { organization: string; hub: string; layout: HubLayout }): Promise<void> {
  await assertOrganizationAccess(api, organization);
  const writers = [...await repositoryWriters(api, hub), ...await teamWriters(api, hub)];
  if (writers.length) throw Error(`${hub} holds the keys, so only admins may write to it. Remove write access for ${writers.join(', ')} at https://github.com/${hub}/settings/access, then rerun.`);
  await assertHubWorkflows(api, hub, layout);
}

async function assertOrganizationAccess(api: GitHubApi, organization: string): Promise<void> {
  const org = await getRecord(api, `/orgs/${organization}`);
  if (!['none', 'read'].includes(String(org.default_repository_permission))) throw Error(`Every member of ${organization} can write to new repositories (base permission "${org.default_repository_permission}"), so any member could read the hub's keys. Set the base permission to Read or No permission at https://github.com/organizations/${organization}/settings/member_privileges, then rerun.`);
}

async function repositoryWriters(api: GitHubApi, hub: string): Promise<string[]> {
  const writers: string[] = [];
  for (let page = 1; page <= 20; page++) {
    const response = await api.request('GET', `/repos/${hub}/collaborators?affiliation=all&per_page=100&page=${page}`);
    if (response.status !== 200 || !Array.isArray(response.body)) throw Error(`Could not list who can access ${hub} (HTTP ${response.status}).`);
    for (const entry of response.body.map(record)) {
      if (nonAdminWriter(entry)) writers.push(String(entry.login));
    }
    if (response.body.length < 100) break;
  }
  return writers;
}

function nonAdminWriter(entry: Record<string, unknown>): boolean {
  const permissions = record(entry.permissions ?? {});
  return (permissions.push === true || permissions.maintain === true) && permissions.admin !== true;
}

async function teamWriters(api: GitHubApi, hub: string): Promise<string[]> {
  const writers: string[] = [];
  const teams = await api.request('GET', `/repos/${hub}/teams?per_page=100`);
  if (teams.status !== 200 || !Array.isArray(teams.body)) throw Error(`Could not list the teams with access to ${hub} (HTTP ${teams.status}).`);
  for (const team of teams.body.map(record)) if (!['pull', 'triage', 'admin'].includes(String(team.permission))) writers.push(`team ${String(team.slug)}`);
  return writers;
}

async function assertHubWorkflows(api: GitHubApi, hub: string, layout: HubLayout): Promise<void> {
  const workflows = await api.request('GET', `/repos/${hub}/contents/.github/workflows`);
  if (workflows.status === 200 && Array.isArray(workflows.body) && workflows.body.some(entry => `.github/workflows/${record(entry).name}` !== layout.workflowPath)) {
    throw Error(`${hub} has workflows other than ${PRODUCT_NAME}'s, and any of them could read its keys. Remove them, or rerun with --hub-repository to use a new hub.`);
  }
  if (workflows.status !== 200 && workflows.status !== 404) throw new GitHubError('HUB_WORKFLOWS', workflows.status);
}

/**
 * Creates the hub, or adopts an earlier one in the layout its manifest is in: a hub made under the earlier name keeps
 * every durable name (see identity.ts), so it is never given a second workflow or a second set of secrets.
 */
export async function ensureHub(api: GitHubApi, { organization, name }: { organization: string; name: string }, progress: Progress) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/.test(name)) throw Error('Invalid hub repository name');
  const task = progress.task(`Preparing the hub repository ${organization}/${name}`);
  const found = await findOrCreateHub(api, { organization, name });
  const hub = await readyHub(api, { organization, name }, found.body);
  const { recordedApps, layout } = await readHubLayout(api, { ...hub, organization, created: found.created });
  task.done(`${found.created ? 'Created' : 'Using'} the private hub repository ${hub.repository}`);
  return { hub: { repository: hub.repository, branch: hub.branch, id: positiveId(hub.id) }, recordedApps, layout };
}

interface HubRepositoryName { organization: string; name: string }

async function findOrCreateHub(api: GitHubApi, { organization, name }: HubRepositoryName) {
  let response = await api.request('GET', `/repos/${organization}/${name}`);
  let created = false;
  if (response.status === 404) {
    response = await api.request('POST', `/orgs/${organization}/repos`, { name, private: true, auto_init: true, has_issues: true, has_projects: false,
      has_wiki: false, description: `${PRODUCT_NAME}: file an Agent task issue here to have an agent change one of this organization's repositories.` });
    if (response.status !== 201) throw Error(`Could not create ${organization}/${name} (HTTP ${response.status}). Your GitHub CLI login needs the repo scope and permission to create repositories: gh auth refresh -h github.com -s repo,admin:org`);
    created = true;
  } else if (response.status !== 200) throw new GitHubError('HUB_LOOKUP', response.status);
  return { body: response.body, created };
}

async function readyHub(api: GitHubApi, { organization, name }: HubRepositoryName, body: unknown) {
  const repo = record(body);
  const repository = String(repo.full_name).toLowerCase();
  if (repo.private !== true || repo.archived !== false || record(repo.permissions ?? {}).admin !== true || typeof repo.default_branch !== 'string' ||
    repository !== `${organization}/${name}`.toLowerCase()) throw Error(`${organization}/${name} must be a private, active repository you administer. Rerun with --hub-repository to use another name.`);
  const branch = repo.default_branch;
  await waitForBranch(api, repository, branch);
  return { repository, id: repo.id, branch };
}

async function waitForBranch(api: GitHubApi, repository: string, branch: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    const ref = await api.request('GET', `/repos/${repository}/git/ref/heads/${encodeURIComponent(branch)}`);
    if (ref.status === 200) break;
    if (attempt >= 15) throw Error(`${repository} has no commits yet. Add a README in GitHub, then rerun.`);
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
}

interface HubLocation { organization: string; repository: string; branch: string }

async function readHubLayout(api: GitHubApi, location: HubLocation & { created: boolean }) {
  if (!location.created) {
    for (const layout of HUB_LAYOUTS) {
      const recordedApps = await readHubMarker(api, location, layout);
      if (recordedApps) return { recordedApps, layout };
    }
    await verifyUnclaimedRepository(api, location);
  }
  return { recordedApps: [], layout: CURRENT_LAYOUT };
}

async function readHubMarker(api: GitHubApi, { organization, repository, branch }: HubLocation, layout: HubLayout): Promise<number[] | undefined> {
  const marker = await api.request('GET', `/repos/${repository}/contents/${layout.manifestPath}?ref=${encodeURIComponent(branch)}`);
  if (marker.status === 404) return undefined;
  if (marker.status !== 200) throw new GitHubError('HUB_MARKER', marker.status);
  const manifest = JSON.parse(Buffer.from(String(record(marker.body).content ?? ''), 'base64').toString('utf8'));
  if (String(manifest.organization) !== organization) throw Error(`${repository} is the hub of another organization.`);
  if (manifest.kind !== undefined && manifest.kind !== layout.manifestKind) throw Error(`${repository}/${layout.manifestPath} is not a ${PRODUCT_NAME} hub manifest.`);
  return [manifest.app, manifest.trigger].filter(app => Number.isSafeInteger(app?.id)).map(app => app.id);
}

async function verifyUnclaimedRepository(api: GitHubApi, { repository, branch }: HubLocation): Promise<void> {
  const root = await getRecord(api, `/repos/${repository}/git/trees/${encodeURIComponent(branch)}`).catch(() => ({ tree: [] }));
  const names = Array.isArray(root.tree) ? root.tree.map(entry => String(record(entry).path)) : [];
  if (names.some(entry => !['README.md', '.gitignore', 'LICENSE'].includes(entry))) {
    throw Error(`${repository} already exists and is not a ${PRODUCT_NAME} hub. Rerun with --hub-repository <name> to create a different one.`);
  }
}
