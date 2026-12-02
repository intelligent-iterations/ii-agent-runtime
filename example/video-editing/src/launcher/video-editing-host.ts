import { execFileSync, spawnSync } from 'node:child_process';
import { homedir } from 'node:os';

export type RunHostCommand = (
  command: 'docker' | 'npm' | 'tar',
  args: string[],
  options?: { cwd?: string; inherit?: boolean },
) => string;

export interface VideoEditingHost {
  runCommand: RunHostCommand;
  /** Run Docker with the terminal attached and return the container's exit code. */
  attachDocker(args: string[]): number;
  platform: NodeJS.Platform;
  home: string;
  user: { uid: number; gid: number };
}

export const localHost: VideoEditingHost = {
  runCommand(command, args, options = {}) {
    if (options.inherit) {
      execFileSync(command, args, { cwd: options.cwd, stdio: 'inherit' });
      return '';
    }
    return execFileSync(command, args, { cwd: options.cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1048576 });
  },
  attachDocker(args) {
    // Ctrl-C reaches the coordinator, which cancels the render and cleans up.
    const ignore = () => {};
    process.on('SIGINT', ignore);
    process.on('SIGTERM', ignore);
    try { return spawnSync('docker', args, { stdio: 'inherit' }).status ?? 1; }
    finally {
      process.off('SIGINT', ignore);
      process.off('SIGTERM', ignore);
    }
  },
  platform: process.platform,
  home: homedir(),
  user: { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 },
};
