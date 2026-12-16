import type { CompiledConfiguration } from '../configuration/runtime-configuration.js';
import type { HostDeployment } from './deployment-contracts.js';

const HOST_ID = /^[a-z][a-z0-9-]{1,30}$/;

/** The execution host a runtime configuration declares, so one file describes both the agent and the machine it runs on. */
export function runtimeHost({ configuration }: CompiledConfiguration): HostDeployment {
  const { hosting } = configuration.environment;
  if (!hosting) throw Error('This runtime configuration declares no environment.hosting, so there is no host to compile.');
  if (hosting.provider === 'github')
    throw Error('This runtime is hosted on GitHub Actions, which provides the machine, so there is no host to compile. Declare a cloud provider in environment.hosting to compile one.');
  const id = configuration.id.toLowerCase().replaceAll('_', '-');
  if (!HOST_ID.test(id)) throw Error(`The runtime ID "${configuration.id}" cannot name a host: use 2 to 31 letters, digits and hyphens, starting with a letter.`);
  return { schemaVersion: 1, id, provider: hosting.provider, infrastructure: hosting.infrastructure, providerConfiguration: hosting.providerConfiguration };
}

/** A host declaration has no `environment`; a runtime configuration always does. */
export function isRuntimeConfiguration(declaration: unknown): boolean {
  return !!declaration && typeof declaration === 'object' && Object.hasOwn(declaration, 'environment');
}
