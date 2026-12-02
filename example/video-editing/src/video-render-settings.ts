import {resolve} from 'node:path';

export type Editor = 'hyperframes' | 'remotion' | 'moviepy';
export interface VideoRenderSettings {
  editor: Editor; image: string; workspaceHelperImage?: string; project: string; inputs: string[]; command: string[]; output: string;
  cpu: number; memoryMiB: number; diskGiB: number; timeoutSeconds: number;
  maxInputMiB: number; maxOutputMiB: number; expectedVideos: number;
}
export class VideoRenderSettingsError extends Error {
  constructor(readonly problems: string[]) { super(problems.join('\n')); }
}
const allowed = new Set(['editor', 'image', 'workspaceHelperImage', 'project', 'inputs', 'command', 'output',
  'cpu', 'memoryMiB', 'diskGiB', 'timeoutSeconds', 'maxInputMiB', 'maxOutputMiB', 'expectedVideos']);
const limits = {
  cpu: [1, 4], memoryMiB: [256, 8192], diskGiB: [1, 80], timeoutSeconds: [240, 7200],
  maxInputMiB: [1, 480], maxOutputMiB: [1, 240], expectedVideos: [1, 32],
} as const;
const immutableImage = /^[A-Za-z0-9][A-Za-z0-9./:_-]*@sha256:[a-f0-9]{64}$/;

export function parseVideoRenderSettings(rawSettings: unknown, directory: string, overrides: { image?: string } = {}): VideoRenderSettings {
  const settings = configFields(rawSettings, overrides);
  const errors = Object.keys(settings).filter(key => !allowed.has(key)).map(key => `Unknown setting ${key}.`);
  validateImages(settings, errors);
  validatePaths(settings, errors);
  validateLimits(settings, errors);
  if (errors.length) throw new VideoRenderSettingsError(errors);
  return { ...settings, project: resolve(directory, settings.project as string),
    output: resolve(directory, settings.output as string) } as unknown as VideoRenderSettings;
}

function configFields(rawSettings: unknown, overrides: { image?: string }): Record<string, unknown> {
  const supplied = rawSettings && typeof rawSettings === 'object' && !Array.isArray(rawSettings) ? rawSettings as Record<string, unknown> : {};
  if (overrides.image && supplied.image === undefined) return { ...supplied, image: overrides.image };
  return { ...supplied };
}

function validateImages(settings: Record<string, unknown>, errors: string[]): void {
  if (!['hyperframes', 'remotion', 'moviepy'].includes(String(settings.editor)))
    errors.push('editor: choose hyperframes, remotion or moviepy.');
  if (!isImmutableImage(settings.image) || settings.image.length > 512)
    errors.push('image: supply your editor image including its @sha256 digest, or leave image out and npm run demo builds one.');
  if (settings.workspaceHelperImage !== undefined && !isImmutableImage(settings.workspaceHelperImage))
    errors.push('workspaceHelperImage: supply an immutable image with GNU util-linux and e2fsprogs, or omit it to use image.');
}

function isImmutableImage(imageReference: unknown): imageReference is string {
  return typeof imageReference === 'string' && immutableImage.test(imageReference);
}

function validatePaths(settings: Record<string, unknown>, errors: string[]): void {
  for (const key of ['project', 'output']) {
    const path = settings[key];
    if (typeof path !== 'string' || !path || /[\0\r\n]/.test(path)) errors.push(`${key}: supply a directory path.`);
  }
  if (!validList(settings.inputs, validInput))
    errors.push('inputs: list relative files/directories inside project, without dotfiles or parent paths.');
  if (!validList(settings.command, validArgument))
    errors.push('command: supply an executable and its arguments as a JSON array.');
}

function validList(candidateList: unknown, valid: (entry: unknown) => boolean): boolean {
  return Array.isArray(candidateList) && candidateList.length > 0 && candidateList.length <= 128 && candidateList.every(valid);
}

function validInput(path: unknown): boolean {
  return typeof path === 'string' && /^[A-Za-z0-9][A-Za-z0-9_./ -]*$/.test(path)
    && path.split('/').every(part => part && !part.startsWith('.'));
}

function validArgument(argument: unknown): boolean {
  return typeof argument === 'string' && argument.length > 0 && argument.length <= 8192 && !argument.includes('\0');
}

function validateLimits(settings: Record<string, unknown>, errors: string[]): void {
  for (const [key, [min, max]] of Object.entries(limits)) {
    const value = settings[key];
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max)
      errors.push(`${key}: choose an integer from ${min} to ${max}.`);
  }
}
