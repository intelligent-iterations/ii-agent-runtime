import type { GitHubApi } from '../src/github/github-api.js';
import type { PipelineTrigger } from '../src/execution/factory-pipeline.js';
import { compileFactoryRuntime } from '../src/runtime.js';
import { fixture, issueOptions } from './pipeline-fixture.js';

const identity = { repository: 'example/control', workflowSha: 'a'.repeat(40), repositoryId: 1, runId: 2, attempt: 1 };
const trigger: PipelineTrigger = { kind: 'github-issue', api: { requests: 0, request: async () => { throw Error('unused'); } } as GitHubApi, run: identity, event: {},
  current: compileFactoryRuntime(fixture()), readRequest: () => ({ repository: undefined, base: undefined }), options: issueOptions };
export const unboundPipelineOptions = { trigger, consumer: { name: 'sample-app', displayName: 'Sample App' }, secrets: { codeHostKey: 'synthetic-pem', modelKey: 'synthetic-model-key' }, host: { workParent: '/nonexistent', executablePath: '/usr/bin' } };
export const boundPipelineOptions = { ...unboundPipelineOptions, executionTarget: { provision: async () => { throw Error('Unused explicit target'); }, close: async () => {} } };
