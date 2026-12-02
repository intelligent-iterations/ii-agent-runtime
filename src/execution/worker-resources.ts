import { Ajv } from 'ajv';
import { compileConfiguration, canonicalJson, type CompiledConfiguration } from '../configuration/runtime-configuration.js';
import { runtimeConfigurationSchema } from '../configuration/configuration-schema.js';
import type { WorkerResources } from './execution-target.js';

const { image, cpu, memoryMiB, diskGiB, userNamespaces } = runtimeConfigurationSchema.properties.environment.properties;
const timeout = runtimeConfigurationSchema.properties.limits.properties.timeoutMinutes;
const validate = new Ajv({ strict: true, ownProperties: true }).compile<WorkerResources>({
  type: 'object',
  required: ['configurationDigest', 'cpu', 'image', 'memoryMiB', 'timeoutSeconds'],
  additionalProperties: false,
  properties: {
    image, cpu, memoryMiB, diskGiB, userNamespaces,
    timeoutSeconds: { type: timeout.type, minimum: timeout.minimum * 60, maximum: timeout.maximum * 60 },
    configurationDigest: { type: 'string', pattern: '^sha256:[a-f0-9]{64}$' },
  },
});

/** The execution target receives no prompt, source-host settings, permissions, or credentials. */
export function workerResources(compiled: CompiledConfiguration): WorkerResources {
  const checked = compileConfiguration(compiled.configuration);
  if (checked.canonical !== compiled.canonical || checked.artifactDigest !== compiled.artifactDigest || checked.setupDigest !== compiled.setupDigest) throw Error('Configuration binding mismatch');
  const { image, cpu, memoryMiB, userNamespaces, diskGiB } = checked.configuration.environment;
  return { image, cpu, memoryMiB, ...(diskGiB === undefined ? {} : { diskGiB }), ...(userNamespaces === undefined ? {} : { userNamespaces }), timeoutSeconds: checked.configuration.limits.timeoutMinutes * 60, configurationDigest: checked.artifactDigest };
}

export function validateWorkerResources(requestedResources: WorkerResources): WorkerResources {
  const normalizedResources: unknown = JSON.parse(canonicalJson(requestedResources));
  if (!validate(normalizedResources)) throw Error('Invalid worker resources');
  return normalizedResources;
}
