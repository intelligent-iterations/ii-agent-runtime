import { createHash } from 'node:crypto';
import { Ajv } from 'ajv';
import { isAlias, isMap, isScalar, isSeq, LineCounter, parseAllDocuments, type Document, type Scalar, type YAMLMap } from 'yaml';
import { canonicalJson, ConfigurationError, MAX_CONFIGURATION_BYTES } from './configuration-json.js';
import { runtimeConfigurationSchema, schemaError } from './configuration-schema.js';
import type { RuntimeConfiguration } from './configuration-types.js';

export type { RuntimeConfiguration } from './configuration-types.js';
export { canonicalJson, ConfigurationError, type ConfigurationErrorDetails } from './configuration-json.js';
const validate = new Ajv({ strict: true, allErrors: false }).compile<RuntimeConfiguration>(runtimeConfigurationSchema);
export interface CompiledConfiguration {
  configuration: RuntimeConfiguration;
  canonical: string;
  setupDigest: string;
  artifactDigest: string;
}
export const digest = (value: string | Buffer): string => `sha256:${createHash('sha256').update(value).digest('hex')}`;

export function compileConfiguration(rawConfiguration: unknown): CompiledConfiguration {
  const configuration: unknown = JSON.parse(canonicalJson(rawConfiguration));
  if (!validate(configuration)) throw schemaError('SCHEMA', validate.errors?.[0]);
  if (configuration.limits.maxCostMicrousdPerMonth < configuration.limits.maxModelCostMicrousdPerRun) throw new ConfigurationError('BUDGET');
  if (configuration.limits.maxRunsPerSubject > configuration.limits.maxRunsPerMonth) throw new ConfigurationError('RUN_LIMIT');
  const bindings = configuration.credentialBindings;
  if (bindings) {
    const references = bindings.map(binding => canonicalJson(binding));
    if (new Set(references).size !== references.length) throw new ConfigurationError('DUPLICATE_CREDENTIAL_BINDING');
    bindings.sort((left, right) => canonicalJson(left) < canonicalJson(right) ? -1 : canonicalJson(left) > canonicalJson(right) ? 1 : 0);
  }
  const canonical = canonicalJson(configuration);
  const { revision: _revision, ...semantic } = configuration;
  return { configuration, canonical, setupDigest: digest(canonicalJson(semantic)), artifactDigest: digest(canonical) };
}

/** Optional build-time helper; runtime never imports a customer's configuration module. */
export function defineRuntime(runtimeConfiguration: RuntimeConfiguration): RuntimeConfiguration {
  return compileConfiguration(runtimeConfiguration).configuration;
}

/** Strict YAML subset: strings and JSON scalar spellings, without YAML coercions. */
function parseConfigurationDocument(source: string, format: 'json' | 'yaml') {
  if (Buffer.byteLength(source) > MAX_CONFIGURATION_BYTES) throw new ConfigurationError('SIZE');
  if (format === 'json') {
    try { JSON.parse(source); } catch { throw new ConfigurationError('JSON_SYNTAX'); }
  }
  const lines = new LineCounter();
  const fail = (code: string, offset = 0): never => {
    const position = lines.linePos(offset);
    throw new ConfigurationError(code, { location: { line: position.line, column: position.col } });
  };
  const doc = parseDocument(source, lines, fail);
  inspectDocument(doc, fail);
  return {
    value: doc.toJS({ maxAliasCount: 0 }) as unknown,
    position(pointer: string) {
      const path = pointer ? pointer.slice(1).split('/').map(part => part.replace(/~1/g, '/').replace(/~0/g, '~')) : [];
      const node = doc.getIn(path, true);
      const offset = isDocumentValue(node) ? node.range?.[0] ?? 0 : 0;
      const position = lines.linePos(offset);
      return { line: position.line, column: position.col };
    },
  };
}

type DocumentFailure = (code: string, offset?: number) => never;

function parseDocument(source: string, lines: LineCounter, fail: DocumentFailure): Document {
  let documents;
  try {
    documents = parseAllDocuments(source, { version: '1.2', schema: 'core', uniqueKeys: true, merge: false,
      strict: true, prettyErrors: false, lineCounter: lines, logLevel: 'silent' });
  } catch { return fail('SYNTAX'); }
  if (documents.length !== 1) return fail('DOCUMENT_COUNT');
  const doc = documents[0]!;
  const error = doc.errors[0] ?? doc.warnings[0];
  if (error) return fail('SYNTAX', error.pos[0]);
  if (hasExplicitDirectives(doc)) return fail('DIRECTIVE');
  return doc;
}

function hasExplicitDirectives(doc: Document): boolean {
  return !!doc.directives?.yaml.explicit || Object.entries(doc.directives?.tags ?? {}).some(([key, value]) =>
    !((key === '!' && value === '!') || (key === '!!' && value === 'tag:yaml.org,2002:')));
}

function isDocumentValue(node: unknown) {
  return isMap(node) || isSeq(node) || isScalar(node);
}

function inspectDocument(doc: Document, fail: DocumentFailure): void {
  let nodes = 0;
  function inspect(node: unknown, depth: number): void {
    if (++nodes > 50_000 || depth > 64) fail('COMPLEXITY');
    const value = untaggedValue(node, fail);
    if (isMap(value)) inspectMap(value, item => inspect(item, depth + 1), fail);
    else if (isSeq(value)) value.items.forEach(item => inspect(item, depth + 1));
    else if (implicitScalar(value)) fail('IMPLICIT_TYPE', value.range?.[0]);
  }
  inspect(doc.contents, 0);
}

function untaggedValue(node: unknown, fail: DocumentFailure) {
  if (isAlias(node)) fail('ALIAS', node.range?.[0]);
  if (!isDocumentValue(node)) return fail('NODE');
  if (node.anchor || node.tag) fail('TAG_OR_ANCHOR', node.range?.[0]);
  return node;
}

function inspectMap(node: YAMLMap, inspect: (item: unknown) => void, fail: DocumentFailure): void {
  for (const pair of node.items) {
    if (!isScalar(pair.key) || typeof pair.key.value !== 'string' || pair.key.value === '<<') fail('KEY', node.range?.[0]);
    inspect(pair.key);
    inspect(pair.value);
  }
}

function implicitScalar(node: Scalar): boolean {
  return node.type === 'PLAIN' && typeof node.value !== 'string' &&
    !/^(?:null|true|false|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)$/.test(node.source ?? '');
}

export function parseConfigurationText(source: string, format: 'json' | 'yaml'): unknown {
  return parseConfigurationDocument(source, format).value;
}

export function compileConfigurationText(source: string, format: 'json' | 'yaml'): CompiledConfiguration {
  const configurationDocument = parseConfigurationDocument(source, format);
  try { return compileConfiguration(configurationDocument.value); }
  catch (error) {
    if (error instanceof ConfigurationError && error.pointer !== undefined) {
      throw new ConfigurationError(error.code, { location: configurationDocument.position(error.pointer), pointer: error.pointer, detail: error.detail });
    }
    throw error;
  }
}
