import { readFileSync } from 'node:fs';
import type { ErrorObject } from 'ajv';
import { ConfigurationError } from './configuration-json.js';

type IntegerBounds = { type: 'integer'; minimum: number; maximum: number };
type RuntimeSchema = {
  properties: {
    environment: { properties: {
      image: { type: 'string'; pattern: string; maxLength: number };
      cpu: IntegerBounds;
      memoryMiB: IntegerBounds;
      diskGiB: IntegerBounds;
      userNamespaces: { type: 'boolean' };
    } };
    limits: { properties: { timeoutMinutes: IntegerBounds } };
  };
};
export const runtimeConfigurationSchema: RuntimeSchema =
  JSON.parse(readFileSync(new URL('../../schemas/runtime-configuration.json', import.meta.url), 'utf8'));

export function schemaError(code: string, error?: ErrorObject): ConfigurationError {
  let detail = error?.message;
  if (error?.keyword === 'required') {
    detail = `Add the required field ${JSON.stringify(error.params.missingProperty)}.`;
  } else if (error?.keyword === 'additionalProperties') {
    const key = String(error.params.additionalProperty);
    const field = key.length > 80 ? `${key.slice(0, 80)}...` : key;
    detail = `Remove the unexpected field ${JSON.stringify(field)}.`;
  }
  return new ConfigurationError(code, { pointer: error?.instancePath, detail });
}
