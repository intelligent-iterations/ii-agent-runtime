import { types } from 'node:util';

export const MAX_CONFIGURATION_BYTES = 1024 * 1024;
interface SourceLocation { line: number; column: number }
export interface ConfigurationErrorDetails {
  location?: SourceLocation | undefined;
  pointer?: string | undefined;
  detail?: string | undefined;
}

export class ConfigurationError extends Error {
  declare readonly location?: SourceLocation | undefined;
  declare readonly pointer?: string | undefined;
  declare readonly detail?: string | undefined;

  constructor(code: string, details?: ConfigurationErrorDetails);
  constructor(code: string, location?: SourceLocation, pointer?: string, detail?: string);
  constructor(readonly code: string, detailsOrLocation?: ConfigurationErrorDetails | SourceLocation,
    ...legacy: [pointer?: string, detail?: string]) {
    const { location, pointer, detail } = errorDetails(detailsOrLocation, legacy);
    const where = location ? ` at line ${location.line}, column ${location.column}` : pointer ? ` at ${pointer}` : '';
    super(`Invalid configuration (${code})${where}${detail ? `: ${detail}` : ''}`);
    this.name = 'ConfigurationError';
    this.location = location;
    this.pointer = pointer;
    this.detail = detail;
  }
}

function errorDetails(details: ConfigurationErrorDetails | SourceLocation | undefined,
  [pointer, detail]: [pointer?: string, detail?: string]): ConfigurationErrorDetails {
  if (details && 'line' in details) return { location: details, pointer, detail };
  return details ?? { pointer, detail };
}

/** RFC 8785 JSON serialization, rejecting executable or lossy JavaScript values. */
export function canonicalJson(input: unknown): string {
  let count = 0;
  let bytes = 0;
  const ancestors = new Set<object>();
  const string = (value: string) => {
    if (!value.isWellFormed()) fail('UNICODE');
    bytes += Buffer.byteLength(value);
    if (bytes > MAX_CONFIGURATION_BYTES) fail('SIZE');
    return JSON.stringify(value);
  };
  function encode(value: unknown, depth: number): string {
    if (++count > 50_000 || depth > 64) fail('COMPLEXITY');
    if (typeof value === 'string') return string(value);
    if (isJsonPrimitive(value)) return JSON.stringify(value);
    if (typeof value !== 'object' || value === null || types.isProxy(value)) return fail('DATA');
    if (ancestors.has(value)) fail('DATA');
    const fields = ownDataFields(value);
    ancestors.add(value);
    const encodedValue = Array.isArray(value)
      ? `[${Array.from({ length: value.length }, (_, index) => encode(fields.get(String(index)), depth + 1)).join(',')}]`
      : `{${[...fields.keys()].sort().map(key => `${string(key)}:${encode(fields.get(key), depth + 1)}`).join(',')}}`;
    ancestors.delete(value);
    return encodedValue;
  }
  const jsonText = encode(input, 0);
  if (Buffer.byteLength(jsonText) > MAX_CONFIGURATION_BYTES) fail('SIZE');
  return jsonText;
}

function fail(code: string): never {
  throw new ConfigurationError(code);
}

function isJsonPrimitive(value: unknown): value is null | boolean | number {
  return value === null || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value));
}

function ownDataFields(value: object): Map<string, unknown> {
  const arrayLength = plainArrayLength(value);
  const keys = Reflect.ownKeys(value);
  if (keys.length > 50_000 || (arrayLength !== undefined && keys.length !== arrayLength + 1)) fail('DATA');

  const fields = new Map<string, unknown>();
  for (const key of keys) {
    if (typeof key !== 'string') fail('DATA');
    if (arrayLength !== undefined && key === 'length') continue;
    fields.set(key, fieldValue(value, key, arrayLength));
  }
  return fields;
}

function plainArrayLength(value: object): number | undefined {
  const array = Array.isArray(value);
  if (Object.getPrototypeOf(value) !== (array ? Array.prototype : Object.prototype)) fail('DATA');
  return array ? value.length : undefined;
}

function fieldValue(value: object, key: string, arrayLength: number | undefined): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
  if (!descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) fail('DATA');
  if (arrayLength !== undefined && (!/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= arrayLength)) fail('DATA');
  return descriptor.value;
}
