import { createGrant } from '@intelligent-iterations/ii-agent-runtime/runtime';
import { defineGitHubWriteTool } from '../src/grants/github-write-tool.js';

// The same agent narrowed to the README of the same repository and branch.
const repository = 'GoogleCloudPlatform/secrets-store-csi-driver-provider-gcp';
const subject = 'agent:codex';
const writeFile = defineGitHubWriteTool({ repository, subject, credentialKey: 'csi-provider-agent-key' });

export default {
  subject,
  tools: [writeFile],
  grants: [createGrant({
    subject, tool: writeFile,
    resources: { repository: [repository], branch: ['main'], path: ['README.md'] },
  })],
};
