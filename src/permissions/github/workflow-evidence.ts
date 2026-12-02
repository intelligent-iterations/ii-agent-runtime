import { readProviderJson } from '../provider-http.js';

export interface GitHubRepositoryEvidence {
  repository: string;
  branch: string;
  observedAt: number;
  source: string;
  actionsEnabled: boolean;
  /** Workflow files read at the inspected ref. Their contents are data, never executed. */
  workflows: readonly { path: string; content: string }[];
  complete: boolean;
}
/** Collector runs in the trusted supervisor with read access, independently of the agent's grants. */
export type GitHubEvidenceCollector = (repository: string, branch: string, signal: AbortSignal) => Promise<GitHubRepositoryEvidence>;

interface GitHubEvidenceOptions { token(): Promise<string>; fetch?: typeof fetch }
type EvidenceRead = (path: string, optional?: boolean) => Promise<any>;

export function githubEvidenceCollector(options: GitHubEvidenceOptions): GitHubEvidenceCollector {
  return async (repository, branch, signal) => {
    if (!/^[a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+$/.test(repository)) throw Error('Invalid repository');
    const token = await options.token();
    return readRepository({ repository, branch }, evidenceReader(options, token, signal));
  };
}

function evidenceReader(options: GitHubEvidenceOptions, token: string, signal: AbortSignal): EvidenceRead {
  return async (path, optional = false) => {
    const response = await (options.fetch ?? fetch)(new URL(path, 'https://api.github.com'), { redirect: 'error', signal,
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' } });
    if (response.ok) return readProviderJson(response);
    await response.body?.cancel();
    if (optional && response.status === 404) return null;
    throw Error('GitHub evidence unavailable');
  };
}

async function readRepository({ repository, branch }: { repository: string; branch: string }, read: EvidenceRead): Promise<GitHubRepositoryEvidence> {
  const path = `/repos/${repository}`;
  const permissions = await read(`${path}/actions/permissions`);
  if (typeof permissions.enabled !== 'boolean') throw Error('Invalid Actions evidence');
  // Resolve the branch once and read every file at that immutable commit.
  const commit = await read(`${path}/commits/${encodeURIComponent(branch)}`);
  if (!/^[a-f0-9]{40}$/.test(commit.sha)) throw Error('Invalid commit evidence');
  const collection = await readWorkflows({ path, sha: commit.sha }, read);
  return { repository, branch, actionsEnabled: permissions.enabled, observedAt: Date.now(),
    source: `https://api.github.com${path}/commits/${commit.sha}`, ...collection };
}

async function readWorkflows({ path, sha }: { path: string; sha: string }, read: EvidenceRead) {
  const entries = await read(`${path}/contents/.github/workflows?ref=${sha}`, true);
  if (entries !== null && !Array.isArray(entries)) throw Error('Invalid workflow evidence');
  const workflows: Array<{ path: string; content: string }> = [];
  let complete = true;
  for (const entry of entries ?? []) {
    if (entry.type !== 'file') {
      complete = false;
      continue;
    }
    if (!/\.ya?ml$/.test(entry.path)) continue;
    const file = await readWorkflow(entry.path, { path, sha, count: workflows.length }, read);
    if (file) workflows.push(file);
    else complete = false;
  }
  return { workflows, complete };
}

async function readWorkflow(file: string, { path, sha, count }: { path: string; sha: string; count: number }, read: EvidenceRead) {
  if (count >= 64 || !/^\.github\/workflows\/[a-zA-Z0-9._-]+\.ya?ml$/.test(file)) return;
  const value = await read(`${path}/contents/${file}?ref=${sha}`);
  if (value.encoding === 'base64' && typeof value.content === 'string')
    return { path: file, content: Buffer.from(value.content, 'base64').toString('utf8') };
}
