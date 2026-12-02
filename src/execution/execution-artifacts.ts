import { closeSync, fsyncSync, mkdirSync, openSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { canonicalJson, ConfigurationError, digest } from '../configuration/runtime-configuration.js';
import { readBounded, requireDirectory } from '../configuration/artifact-files.js';
import { compileExecutionInputs, type CompiledExecutionInputs, type ExecutionInputOptions } from '../configuration/execution-inputs.js';

function parseRecord(text: string): unknown {
  try { return JSON.parse(text); } catch { throw new ConfigurationError('EXECUTION_ARTIFACT_JSON'); }
}

function syncFile(path: string, content: string): void {
  const descriptor = openSync(path, 'wx', 0o600);
  try { writeFileSync(descriptor, content); fsyncSync(descriptor); } finally { closeSync(descriptor); }
}
function syncDirectory(path: string): void {
  const descriptor = openSync(path, 'r');
  try { fsyncSync(descriptor); } finally { closeSync(descriptor); }
}

/** Immutable input artifact. The consumer owns retention; external references are not fetched or attested. */
export function saveExecutionInputsArtifact(artifactParentDirectory: string, rawExecutionInputs: unknown, validationOptions: ExecutionInputOptions = {}): string {
  const compiled = compileExecutionInputs(rawExecutionInputs, validationOptions);
  const root = requireDirectory(artifactParentDirectory);
  const path = join(root, `execution-inputs-${randomUUID()}`);
  mkdirSync(path, { mode: 0o700 });
  // A partial write remains owned and inspectable; never overwrite or delete another attempt's record.
  syncFile(join(path, '.owner'), randomUUID());
  syncFile(join(path, 'canonical.json'), compiled.canonical);
  syncFile(join(path, 'manifest.json'), canonicalJson({ schemaVersion: 1, kind: 'execution-inputs',
    artifactDigest: compiled.artifactDigest, inputDigest: compiled.inputDigest, setupDigest: compiled.setupDigest,
    bytes: Buffer.byteLength(compiled.canonical) }));
  syncDirectory(path);
  syncDirectory(root);
  return path;
}

export interface ExecutionArtifactRequest {
  expectedArtifactDigest: string;
  maxBytes: number;
}

interface ExecutionArtifactManifest {
  artifactDigest: string;
  bytes: number;
  inputDigest: string;
  setupDigest: string;
}

/** The expected digest must come from a trusted run record, independently of the artifact. */
export function loadExecutionInputsArtifact(directory: string, request: ExecutionArtifactRequest, validationOptions?: ExecutionInputOptions): CompiledExecutionInputs;
export function loadExecutionInputsArtifact(directory: string, expectedArtifactDigest: string, maxBytes: number,
  validationOptions?: ExecutionInputOptions): CompiledExecutionInputs;
export function loadExecutionInputsArtifact(directory: string, requestOrDigest: ExecutionArtifactRequest | string,
  ...args: unknown[]): CompiledExecutionInputs {
  const { request, options } = normalizeArtifactRequest(requestOrDigest, args);
  validateArtifactRequest(request);
  const root = requireDirectory(directory);
  const manifest = readExecutionManifest(root, request.maxBytes);
  const text = readVerifiedExecutionInputs(root, manifest, request);
  const compiled = compileExecutionInputs(parseRecord(text), options);
  if (compiled.canonical !== text || compiled.inputDigest !== manifest.inputDigest || compiled.setupDigest !== manifest.setupDigest) {
    throw new ConfigurationError('EXECUTION_ARTIFACT_IDENTITY');
  }
  return compiled;
}

function normalizeArtifactRequest(requestOrDigest: ExecutionArtifactRequest | string, args: readonly unknown[]): {
  request: ExecutionArtifactRequest; options: ExecutionInputOptions;
} {
  if (typeof requestOrDigest === 'string') {
    const [maxBytes, options = {}] = args as [number, ExecutionInputOptions?];
    return { request: { expectedArtifactDigest: requestOrDigest, maxBytes }, options };
  }
  const [options = {}] = args as [ExecutionInputOptions?];
  if (!requestOrDigest || typeof requestOrDigest !== 'object') throw new ConfigurationError('EXECUTION_ARTIFACT_REQUEST');
  return { request: requestOrDigest, options };
}

function validateArtifactRequest({ expectedArtifactDigest, maxBytes }: ExecutionArtifactRequest): void {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 1_048_576 || !/^sha256:[a-f0-9]{64}$/.test(expectedArtifactDigest))
    throw new ConfigurationError('EXECUTION_ARTIFACT_REQUEST');
}

function readExecutionManifest(root: string, maxBytes: number): ExecutionArtifactManifest {
  const manifest = parseRecord(readBounded(join(root, 'manifest.json'), 4096).toString('utf8')) as Record<string, unknown> | null;
  if (!hasManifestFields(manifest) || !validManifestBytes(manifest.bytes, maxBytes)) throw new ConfigurationError('EXECUTION_ARTIFACT_MANIFEST');
  return manifest as unknown as ExecutionArtifactManifest;
}

function hasManifestFields(manifest: Record<string, unknown> | null): manifest is Record<string, unknown> {
  return !!manifest && manifest.schemaVersion === 1 && manifest.kind === 'execution-inputs'
    && canonicalJson(Object.keys(manifest).sort()) === canonicalJson(['artifactDigest', 'bytes', 'inputDigest', 'kind', 'schemaVersion', 'setupDigest']);
}

function validManifestBytes(bytes: unknown, maxBytes: number): boolean {
  return typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes >= 1 && bytes <= maxBytes;
}

function readVerifiedExecutionInputs(root: string, manifest: ExecutionArtifactManifest,
  { expectedArtifactDigest, maxBytes }: ExecutionArtifactRequest): string {
  const bytes = readBounded(join(root, 'canonical.json'), maxBytes);
  if (bytes.length !== manifest.bytes || digest(bytes) !== expectedArtifactDigest || manifest.artifactDigest !== expectedArtifactDigest)
    throw new ConfigurationError('EXECUTION_ARTIFACT_INTEGRITY');
  return bytes.toString('utf8');
}
