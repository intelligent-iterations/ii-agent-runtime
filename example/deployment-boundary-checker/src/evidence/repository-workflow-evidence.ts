import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { githubEvidenceCollector, type GitHubEvidenceCollector } from '@intelligent-iterations/ii-agent-runtime/tools';
import { ConfigurationError } from '../configuration-error.js';

const workflowFile = /^[a-zA-Z0-9._-]+\.ya?ml$/;
/** Workflow files from a local checkout. Actions settings are not visible locally, so Actions is treated as enabled. */
export function localWorkflows(directory: string, scope: { repository: string; branch: string }): GitHubEvidenceCollector {
  let root: string;
  try { root = realpathSync(directory); } catch { throw new ConfigurationError(`--workflows ${directory} does not exist.`); }
  if (!statSync(root).isDirectory()) throw new ConfigurationError(`--workflows ${directory} is not a directory.`);
  const names = () => readdirSync(root).filter(name => workflowFile.test(name)).sort();
  // An empty directory would make every grant look clear. Usually the repository root was passed.
  if (!names().length) {
    const nested = join(directory, '.github', 'workflows');
    const hint = existsSync(nested) && statSync(nested).isDirectory() ? ` Did you mean ${nested}?` : '';
    throw new ConfigurationError(`No workflow files (.yml/.yaml) in ${directory}.${hint}`);
  }
  return async (repository, branch) => {
    if (repository !== scope.repository || branch !== scope.branch) throw Error('Local workflows describe another repository branch');
    const files = names();
    if (files.length > 64) throw Error('Too many workflow files');
    return { repository, branch, actionsEnabled: true, complete: true, observedAt: Date.now(), source: pathToFileURL(root).href,
      workflows: files.map(name => ({ path: `.github/workflows/${name}`, content: readFileSync(join(root, name), 'utf8') })) };
  };
}
/**
 * The GitHub repository and checked-out branch of a local checkout, when `directory` is its `.github/workflows`.
 * Reads `.git/config` and `.git/HEAD` as text and runs nothing in the checkout.
 */
export function checkoutOf(directory: string): { repository?: string; branch?: string } {
  try {
    const root = realpathSync(directory);
    if (basename(root) !== 'workflows' || basename(dirname(root)) !== '.github') return {};
    const git = join(dirname(dirname(root)), '.git');
    const url = /\[remote "origin"\][^[]*?^\s*url\s*=\s*(\S+)/m.exec(readFileSync(join(git, 'config'), 'utf8'))?.[1];
    const repository = url ? /github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(url)?.[1] : undefined;
    const branch = /^ref: refs\/heads\/(\S+)/.exec(readFileSync(join(git, 'HEAD'), 'utf8'))?.[1];
    return { ...(repository ? { repository } : {}), ...(branch ? { branch } : {}) };
  } catch { return {}; }
}

const githubHints: Record<number, string> = {
  401: ' (GITHUB_TOKEN was rejected: set a current token, for example GITHUB_TOKEN=$(gh auth token))',
  403: ' (forbidden or rate limited)',
  404: ' (not found: check repository and branch in the grants file, and that GITHUB_TOKEN can read the repository)',
};
/**
 * Workflow files and Actions settings through GitHub's read API, pinned to the branch's current commit.
 * Reading Actions settings needs repository admin access. Without it (HTTP 403/404), Actions is treated as
 * enabled, as for local workflow files, and a note is added. That can only keep a finding or "can't tell";
 * the clear rule never depends on Actions being disabled. Other failed reads are noted with their HTTP status.
 */
export function githubWorkflows(token: string, notes: Set<string> = new Set(), request: typeof fetch = fetch): GitHubEvidenceCollector {
  const observed: typeof fetch = async (input, init) => {
    const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
    let response: Response;
    try { response = await request(input, init); } catch (error) { notes.add(`GitHub ${path} could not be reached.`); throw error; }
    const repository = missingActionsSettings(path, response.status);
    if (repository) {
      await response.body?.cancel();
      notes.add(`Actions settings for ${repository} need admin access to read, so Actions is treated as enabled.`);
      return Response.json({ enabled: true });
    }
    // A missing .github/workflows directory is not an error; the CLI reports zero workflow files.
    if (!response.ok && !missingWorkflowFolder(path, response.status))
      notes.add(`GitHub ${path} returned HTTP ${response.status}${githubHints[response.status] ?? ''}.`);
    return response;
  };
  return githubEvidenceCollector({ token: async () => token, fetch: observed });
}

function missingActionsSettings(path: string, status: number): string | undefined {
  if (status !== 403 && status !== 404) return;
  return /^\/repos\/([^/]+\/[^/]+)\/actions\/permissions$/.exec(path)?.[1];
}

function missingWorkflowFolder(path: string, status: number): boolean {
  return status === 404 && /\/contents\/\.github\/workflows$/.test(path);
}
