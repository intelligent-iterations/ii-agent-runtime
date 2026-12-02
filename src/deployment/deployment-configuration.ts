import { canonicalJson, digest } from '../configuration/runtime-configuration.js';
import type { HostDeployment } from './deployment-contracts.js';

function object(value: unknown): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype)
    throw Error('Expected deployment object');
}
function keys(value: Record<string, unknown>, names: string[]): void {
  const missing = names.filter(key => !Object.hasOwn(value, key));
  if (missing.length) throw Error(`Execution-host declaration requires: ${missing.join(', ')}`);
  if (Object.keys(value).some(key => !names.includes(key)))
    throw Error(`Unknown execution-host declaration fields. Use only: ${names.join(', ')}`);
}
export function validateDeployment(rawDeployment: unknown): HostDeployment {
  object(rawDeployment);
  keys(rawDeployment, ['schemaVersion', 'id', 'provider', 'infrastructure', 'providerConfiguration']);
  if (
    rawDeployment.schemaVersion !== 1 ||
    typeof rawDeployment.id !== 'string' ||
    !/^[a-z][a-z0-9-]{1,30}$/.test(rawDeployment.id) ||
    typeof rawDeployment.provider !== 'string'
  )
    throw Error('Invalid deployment identity');
  object(rawDeployment.infrastructure);
  object(rawDeployment.providerConfiguration);
  const serialized = canonicalJson(rawDeployment);
  if (
    serialized.length > 512000 ||
    serialized.includes('-----BEGIN PRIVATE KEY-----') ||
    serialized.includes('-----BEGIN RSA PRIVATE KEY-----')
  )
    throw Error('Deployment contains oversized data or private key material');
  return JSON.parse(serialized) as HostDeployment;
}
export const deploymentDigest = (deployment: HostDeployment): string => digest(canonicalJson(deployment));
