import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPipeline } from './factory-pipeline.js';
import { UnsupportedPipelineTarget } from './pipeline-ports.js';
import { compileFactoryRuntime } from '../runtime.js';
import { fixture } from '../../test/pipeline-fixture.js';
import { boundPipelineOptions, unboundPipelineOptions } from '../../test/pipeline-options-fixture.js';

test('GitHub selection never infers execution from control-process tools or isolation choice', () => {
  for (const provider of ['docker', 'openshell'] as const) {
    const config = fixture(); config.environment.provider = provider;
    for (const workParent of ['/control/machine-a', '/control/machine-b']) {
      assert.throws(() => createPipeline(compileFactoryRuntime(config), { ...unboundPipelineOptions,
        host: { workParent, executablePath: '/control/bin' } }),
      (error: unknown) => error instanceof UnsupportedPipelineTarget && error.setting === 'executionTarget');
    }
  }
});

test('an explicit execution binding cannot replace a configured cloud deployment', () => {
  const config = fixture(); const aws = { infrastructure: { ami: 'ami-0123456789abcdef0', instance_type: 't3.medium', subnet_id: 'subnet-0123456789abcdef0', vpc_security_group_ids: ['sg-0123456789abcdef0'], key_name: 'operator' }, providerConfiguration: { region: 'us-east-1' } };
  config.environment.hosting = { provider: 'aws', infrastructure: aws.infrastructure, providerConfiguration: aws.providerConfiguration,
    executorImage: 'example/executor@sha256:' + 'a'.repeat(64), ssh: { user: 'operator', identityFile: '/private/key', knownHostsFile: '/private/hosts' } };
  const compiled = compileFactoryRuntime(config);
  assert.throws(() => createPipeline(compiled, boundPipelineOptions), (error: unknown) => error instanceof UnsupportedPipelineTarget && error.setting === 'executionTarget');
  assert.doesNotThrow(() => createPipeline(compiled, unboundPipelineOptions));
});

test('the pipeline is chosen by configuration and fails closed on a target, source, harness or trigger it has no adapter for', () => {
  const config = fixture();
  assert.doesNotThrow(() => createPipeline(compileFactoryRuntime(config), boundPipelineOptions));
  // The schema admits only known values, so an unknown one can only arrive by bypassing it; the composition root still refuses.
  const compiled = compileFactoryRuntime(config);
  const withoutHosting = changeRuntimeEnvironment(compiled, { hosting: undefined as never });
  assert.throws(() => createPipeline(withoutHosting, boundPipelineOptions), (error: unknown) => error instanceof UnsupportedPipelineTarget && error.setting === 'environment.hosting');
  const withTarget = changeRuntimeEnvironment(compiled, { provider: 'aws' as never });
  assert.throws(() => createPipeline(withTarget, boundPipelineOptions), (error: unknown) => error instanceof UnsupportedPipelineTarget && error.setting === 'environment.provider');
  const withSource = { ...compiled, configuration: { ...compiled.configuration, source: { ...compiled.configuration.source, provider: 'gitlab' as never } } };
  assert.throws(() => createPipeline(withSource, boundPipelineOptions), (error: unknown) => error instanceof UnsupportedPipelineTarget && error.setting === 'source.provider');
  const withHarness = { ...compiled, configuration: { ...compiled.configuration, harness: { ...compiled.configuration.harness, name: 'other' as never } } };
  assert.throws(() => createPipeline(withHarness, boundPipelineOptions), (error: unknown) => error instanceof UnsupportedPipelineTarget && error.setting === 'harness.name');
  assert.throws(() => createPipeline(compiled, { ...boundPipelineOptions, trigger: { ...boundPipelineOptions.trigger, kind: 'email' } as never }),
    (error: unknown) => error instanceof UnsupportedPipelineTarget && error.setting === 'trigger.kind');
  assert.throws(() => createPipeline(compiled, { ...boundPipelineOptions, consumer: { name: 'Bad Name', displayName: 'x' } }), /Invalid consumer name/);
});

function changeRuntimeEnvironment(compiled: ReturnType<typeof compileFactoryRuntime>,
  change: Partial<ReturnType<typeof compileFactoryRuntime>['runtime']['configuration']['environment']>) {
  const { runtime } = compiled;
  const configuration = { ...runtime.configuration, environment: { ...runtime.configuration.environment, ...change } };
  return { ...compiled, runtime: { ...runtime, configuration } };
}
