import { defineTool } from '@intelligent-iterations/ii-agent-runtime/runtime';
import { githubContents } from '@intelligent-iterations/ii-agent-runtime/tools';

interface GitHubWriteToolOptions {
  repository: string;
  subject: string;
  credentialKey: string;
}

export function defineGitHubWriteTool({ repository, subject, credentialKey }: GitHubWriteToolOptions) {
  return defineTool({
    name: 'write-file',
    operation: githubContents().write,
    credential: {
      provider: 'github',
      resource: repository,
      key: credentialKey,
      assignment: subject,
    },
  });
}
