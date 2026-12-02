import type { ToolOperation, ToolOperationDefinition } from '../tool-session.js';
import { githubContentsDefinitions } from './github-contents-definition.js';
import { providerJson, type ProviderToolTransport } from '../provider-http.js';

export function githubContents(transport: ProviderToolTransport = {}) {
  const definitions = githubContentsDefinitions();
  const bind = (definition: ToolOperationDefinition, method: 'GET' | 'PUT'): ToolOperation => ({
    ...definition,
    execute: (input, credential, context) => {
      if (String(input.repository).split('/').some(part => part === '.' || part === '..')) throw Error('Invalid repository');
      for (const key of ['path', 'branch']) if (String(input[key]).split('/').some(part => !part || part === '.' || part === '..') ||
        String(input[key]).includes('..')) throw Error('Invalid repository path');
      const url = new URL(`/repos/${input.repository}/contents/${String(input.path).split('/').map(encodeURIComponent).join('/')}`, 'https://api.github.com');
      if (method === 'GET') url.searchParams.set('ref', String(input.branch));
      return providerJson({ url, ...transport, method,
        ...(method === 'PUT' ? { body: { branch: input.branch, message: input.message, content: input.content,
          ...(input.sha === undefined ? {} : { sha: input.sha }) } } : {}) }, credential, context);
    },
  });
  return { read: bind(definitions.read, 'GET'), write: bind(definitions.write, 'PUT') };
}
