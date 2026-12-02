import { Ajv } from 'ajv';
import { ConfigurationError } from '@intelligent-iterations/ii-agent-runtime/runtime';
import type { RepositoryPermissions } from '../github/github-app-auth.js';

export interface GitHubSourceSettings {
  provider: 'github';
  repository: string;
  appId: number;
  installationId: number;
  permissions?: RepositoryPermissions;
  requireAppOwner?: boolean;
  additionalRepositories: Array<{ repository: string; permissions: RepositoryPermissions }>;
}

const repositoryName = { type: 'string', maxLength: 200, pattern: '^[a-zA-Z0-9][a-zA-Z0-9-]*/[a-zA-Z0-9][a-zA-Z0-9_.-]*$' };
const positiveId = { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
const access = { enum: ['read', 'write'] };
const permissions = {
  type: 'object', additionalProperties: false, minProperties: 1,
  properties: { contents: access, issues: access, pull_requests: access },
};
const validateSource = new Ajv({ strict: true }).compile<GitHubSourceSettings>({
  type: 'object', additionalProperties: false,
  required: ['provider', 'repository', 'appId', 'installationId', 'additionalRepositories'],
  properties: {
    provider: { const: 'github' },
    repository: repositoryName,
    appId: positiveId,
    installationId: positiveId,
    permissions,
    requireAppOwner: { type: 'boolean' },
    additionalRepositories: {
      type: 'array', maxItems: 10,
      items: { type: 'object', additionalProperties: false, required: ['repository', 'permissions'],
        properties: { repository: repositoryName, permissions } },
    },
  },
});

/** Validate and normalize the example's requested repositories before any credentials are issued. */
export function compileGitHubSourceSettings(rawSource: unknown): GitHubSourceSettings {
  if (!validateSource(rawSource)) {
    const error = validateSource.errors?.[0];
    throw new ConfigurationError('SCHEMA', { pointer: `/source${error?.instancePath ?? ''}`, detail: error?.message });
  }

  const repository = rawSource.repository.toLowerCase();
  const owner = repository.split('/')[0];
  const repositories = new Set([repository]);
  const additionalRepositories = rawSource.additionalRepositories.map(grant => {
    const name = grant.repository.toLowerCase();
    if (repositories.has(name)) throw new ConfigurationError('DUPLICATE_REPOSITORY');
    if (name.split('/')[0] !== owner) throw new ConfigurationError('INSTALLATION_OWNER');
    repositories.add(name);
    return { ...grant, repository: name };
  });
  additionalRepositories.sort((left, right) => left.repository < right.repository ? -1 : left.repository > right.repository ? 1 : 0);
  return { ...rawSource, repository, additionalRepositories };
}
