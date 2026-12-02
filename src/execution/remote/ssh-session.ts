import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { commandSession, type RemoteSession } from './remote-command-session.js';

export interface SshSessionOptions {
  address: string;
  user: string;
  identityFile: string;
  knownHostsFile: string;
  port?: number;
  directory: string;
  executablePath: string;
  executorImage: string;
  isolation: 'docker' | 'openshell';
  owner: string;
}
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
export function sshSession(sshOptions: SshSessionOptions): RemoteSession {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(sshOptions.address) || !/^[a-z_][a-z0-9_-]*$/.test(sshOptions.user) ||
    !/^[a-f0-9]{32}$/.test(sshOptions.owner) || !/^[a-zA-Z0-9][a-zA-Z0-9./:_-]*@sha256:[a-f0-9]{64}$/.test(sshOptions.executorImage)) throw Error('Invalid infrastructure SSH destination');
  const args = ['-F', '/dev/null', '-T', '-p', String(sshOptions.port ?? 22),
    '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'IdentitiesOnly=yes',
    '-o', 'GlobalKnownHostsFile=/dev/null', '-o', 'UpdateHostKeys=no', '-o', 'ConnectTimeout=10',
    '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=3', '-o', 'ExitOnForwardFailure=yes',
    '-o', 'UserKnownHostsFile=' + realpathSync(sshOptions.knownHostsFile), '-i', realpathSync(sshOptions.identityFile)];
  const host = `${sshOptions.user}@${sshOptions.address}`;
  const command = ['sudo', '-n', 'docker', 'run', '--rm', '--interactive', '--name', `ii-executor-${sshOptions.owner}`,
    '--network', 'host', '--cap-add', 'NET_ADMIN',
    '--mount', 'type=bind,source=/var/run/docker.sock,target=/var/run/docker.sock',
    '--mount', 'type=bind,source=/var/lib/ii-runtime,target=/var/lib/ii-runtime',
    sshOptions.executorImage, sshOptions.isolation];
  const environment = { PATH: sshOptions.executablePath };
  const child: ChildProcessWithoutNullStreams = spawn('ssh', [...args, host, command.map(quote).join(' ')], { cwd: sshOptions.directory, env: environment, stdio: ['pipe', 'pipe', 'pipe'] });
  // Drain diagnostic output; it is not part of the protocol and may contain account details.
  child.stderr.on('data', () => {});
  let stopped = false;
  child.on('close', () => { stopped = true; });
  child.on('error', error => child.stdout.destroy(error));
  return commandSession(child.stdin, child.stdout, async () => {
    if (stopped) return;
    const exited = new Promise<void>(resolve => child.once('close', () => resolve()));
    const timer = setTimeout(() => child.kill('SIGKILL'), 10000);
    try { await exited; } finally { clearTimeout(timer); }
  });
}
