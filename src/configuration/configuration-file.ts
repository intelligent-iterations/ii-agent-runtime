import { constants, closeSync, fstatSync, openSync, type Stats } from 'node:fs';
import { extname } from 'node:path';
import { readBoundedDescriptor } from './artifact-files.js';
import { compileConfigurationText, parseConfigurationText, type CompiledConfiguration } from './runtime-configuration.js';
import { ConfigurationError, MAX_CONFIGURATION_BYTES } from './configuration-json.js';

/** Authoring files are data only. Builders execute explicitly at build time and emit JSON. */
function readConfigurationFile(path: string) {
  const extension = extname(path).toLowerCase();
  if (!['.json', '.yaml', '.yml'].includes(extension)) throw new ConfigurationError('FILE_FORMAT');
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(descriptor);
    if (!before.isFile() || before.size < 1 || before.size > MAX_CONFIGURATION_BYTES) throw new ConfigurationError('FILE_SIZE');
    const bytes = readBoundedDescriptor(descriptor, MAX_CONFIGURATION_BYTES);
    if (configurationFileChanged(before, fstatSync(descriptor), bytes.length)) throw new ConfigurationError('FILE_CHANGED');
    let source: string;
    try { source = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch { throw new ConfigurationError('UTF8'); }
    return { source, format: extension === '.json' ? 'json' as const : 'yaml' as const };
  } finally { closeSync(descriptor); }
}

function configurationFileChanged(before: Stats, after: Stats, length: number): boolean {
  return length !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs
    || after.ctimeMs !== before.ctimeMs || length > MAX_CONFIGURATION_BYTES;
}

export function compileConfigurationFile(path: string): CompiledConfiguration {
  const { source, format } = readConfigurationFile(path);
  return compileConfigurationText(source, format);
}

export function parseConfigurationFile(path: string): unknown {
  const { source, format } = readConfigurationFile(path);
  return parseConfigurationText(source, format);
}
