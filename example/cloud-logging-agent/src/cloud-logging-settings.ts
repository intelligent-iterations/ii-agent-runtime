import { readFileSync } from 'node:fs';
import { LOG_VIEW_PATTERN, PROJECT_PATTERN, RESOURCE_PATTERN, RESOURCE_TYPES, type ResourceType } from './logging/cloud-logging-query.js';

/** The Google Cloud resource to read and the optional Codex worker settings. */
export interface CloudLoggingSettings {
  project: string;
  resourceType: ResourceType;
  resource: string;
  logView?: string;

  execution?: string;
  image?: string;
  model?: string;
  inputMicrousdPerMillionTokens?: number;
  outputMicrousdPerMillionTokens?: number;
}

const unset = (value: unknown) => typeof value !== 'string' || value.startsWith('YOUR_');

export function readCloudLoggingSettings(path: string): CloudLoggingSettings {
  let text: string;
  try { text = readFileSync(path, 'utf8'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw Error(`${path} not found. Create it with: cp config.example.json ${path}`);
    throw error;
  }
  let rawSettings: unknown;
  try { rawSettings = JSON.parse(text); } catch { throw Error(`${path} is not valid JSON`); }
  return parseCloudLoggingSettings(rawSettings);
}

/** Validates the trusted grant. The placeholders in config.example.json fail here and name the field to edit. */
export function parseCloudLoggingSettings(rawSettings: unknown): CloudLoggingSettings {
  const input = (rawSettings && typeof rawSettings === 'object' ? rawSettings : {}) as Record<string, unknown>;
  if (!matchesSetting(input.project, PROJECT_PATTERN))
    throw Error('Set "project" in config.json to your Google Cloud project ID');
  if (typeof input.resourceType !== 'string' || !Object.hasOwn(RESOURCE_TYPES, input.resourceType))
    throw Error('Set "resourceType" in config.json to cloud_function or cloud_run_revision');
  if (!matchesSetting(input.resource, RESOURCE_PATTERN))
    throw Error('Set "resource" in config.json to the exact function or Cloud Run service name');
  if (input.logView !== undefined && !validLogView(input.logView))
    throw Error('logView must look like locations/global/buckets/_Default/views/VIEW_ID');
  if (input.emulatorEndpoint !== undefined)
    throw Error('Remove "emulatorEndpoint" from config.json: the CLI always reads Cloud Logging. The emulator is used only by npm run test:demo');
  return input as unknown as CloudLoggingSettings;
}

function matchesSetting(value: unknown, pattern: string): boolean {
  return !unset(value) && new RegExp(pattern).test(value as string);
}

function validLogView(logViewPath: unknown): boolean {
  return typeof logViewPath === 'string' && new RegExp(LOG_VIEW_PATTERN).test(logViewPath);
}

/** Codex runs only: the worker image, the selected model and its rates, which the runtime's model gateway uses to bound spend. */
export function validateCodexSettings(settings: CloudLoggingSettings) {
  if (typeof settings.image !== 'string' || !settings.image) throw Error('Set "image" in config.json to the worker image');
  if (unset(settings.model) || !settings.model) throw Error('Set "model" in config.json to a Codex-compatible model');
  for (const key of ['inputMicrousdPerMillionTokens', 'outputMicrousdPerMillionTokens'] as const)
    if (!Number.isSafeInteger(settings[key]) || settings[key]! <= 0) throw Error(`Set ${key} in config.json to the selected model's rate`);
}
