import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, sep } from 'node:path';
import { ensureRunJournalDirectory } from '@intelligent-iterations/ii-agent-runtime/telemetry';
import { VideoRenderSettingsError } from '../video-render-settings.js';
import type { VideoEditingHost } from './video-editing-host.js';
import { VideoDemoError } from './video-demo-error.js';

/** Docker Desktop and Colima share only your home directory with their Linux VM by default. */
function shared(path:string,what:string,host:VideoEditingHost):string {
  const real=realpathSync(path);
  if(host.platform!=='darwin')return real;
  const roots=[host.home,...(process.env.DOCKER_SHARED_DIRS??'').split(':').filter(directory=>isAbsolute(directory)&&existsSync(directory))].map(directory=>realpathSync(directory));
  if(roots.some(root=>real===root||real.startsWith(root+sep)))return real;
  throw new VideoRenderSettingsError([`${what} ${real} is outside your home directory. Docker Desktop and Colima share only your home `+
    `directory with their VM by default: move it under ${host.home}, or add its directory to Docker's file sharing and to DOCKER_SHARED_DIRS.`]);
}

/** The run history folder, created private, if Docker can share it with the coordinator. A run is never refused for its history. */
export function historyMount(host: VideoEditingHost, history: string | undefined, log: (line: string) => void): string | undefined {
  if (!history) return undefined;
  try {
    ensureRunJournalDirectory(history);
    return shared(history, 'The run history', host);
  } catch {
    log(`This render is not recorded in the run history: ${history} must be a private folder Docker shares with its VM.`);
    return undefined;
  }
}

export function coordinatorMounts(host: VideoEditingHost, { configPath, project, output, history }: {
  configPath: string; project: string; output: string; history?: string;
}): string[] {
  try { host.runCommand('docker', ['version', '--format', '{{.Server.Version}}']); }
  catch { throw new VideoDemoError('Docker is not answering. Start Docker Desktop or Colima, then run npm run demo again.'); }

  const mounts = new Set([
    shared(dirname(configPath), 'The config directory', host),
    shared(project, 'The project', host),
    shared(dirname(output), 'The output directory', host),
    ...(history ? [history] : []),
  ]);
  return [...mounts].filter(path => ![...mounts].some(ancestorMount => ancestorMount !== path && path.startsWith(ancestorMount + sep)));
}

export function launchRenderCoordinator(host: VideoEditingHost, run: {
  coordinator: string; mounts: string[]; configPath: string; image?: string; history?: string;
}): number {
  const { coordinator, mounts, configPath, image, history } = run;
  const directory = realpathSync(dirname(configPath));
  // The runtime's helper containers resolve these same-path mounts in Docker's VM.
  const bind = (path: string) => `type=bind,"source=${path.replaceAll('"', '""')}","target=${path.replaceAll('"', '""')}"`;
  // Preserve the caller's ownership of results and use the socket group for Docker access.
  const socket = ['--volume', '/var/run/docker.sock:/var/run/docker.sock'];
  const group = host.runCommand('docker', ['run', '--rm', ...socket, '--entrypoint', 'stat', coordinator, '-c', '%g', '/var/run/docker.sock']).trim();
  return host.attachDocker([
    'run', '--rm', '--init', ...socket, '--user', `${host.user.uid}:${host.user.gid}`, '--group-add', group, '--env', 'HOME=/tmp',
    // The coordinator writes the render's journal straight into your run history, mounted at the same path.
    '--env', history ? `II_RUNTIME_HISTORY_DIR=${history}` : 'II_RUNTIME_HISTORY_DISABLED=1',
    ...mounts.flatMap(path => ['--mount', bind(path)]), '--workdir', directory, coordinator,
    '--config', join(directory, basename(configPath)), ...(image ? ['--image', image] : []),
  ]);
}
