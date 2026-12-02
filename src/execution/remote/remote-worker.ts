import type { RemoteRequestLimits, RemoteSession } from './remote-command-session.js';
import type { Worker, WorkerResources, WorkerCommandRunner } from '../execution-target.js';
import type { ProcessRunner } from '../host-process/trusted-process.js';
import { join } from 'node:path';
import { readFileSync, rmSync, statSync } from 'node:fs';
import { isIPv4 } from 'node:net';

interface RemoteWorkerOptions {
  remote: RemoteSession;
  resources: WorkerResources;
  directory: string;
  owner: string;
  executablePath: string;
  execute: ProcessRunner;
  deadlineMs: number;
  signal?: AbortSignal;
}

type WorkerRequest = RemoteSession['request'];

/** The same worker operations across authenticated cloud transports. */
export async function connectRemoteWorker(remoteWorkerOptions: RemoteWorkerOptions): Promise<Worker> {
  const { remote, resources } = remoteWorkerOptions;
  const request = boundedWorkerRequest(remoteWorkerOptions);
  const { workspace } = await request<{ workspace: string }>('provision', resources, { timeoutMs: 300_000 });
  if (!/^\/[a-zA-Z0-9/_-]+$/.test(workspace)) throw Error('Invalid remote workspace');
  const run = remoteRunner(request);
  return {
    workspace, run,
    load: source => loadSource(source, remoteWorkerOptions, { workspace, run }),
    setup: (commands, setup) => request('setup', { commands, timeoutMs: setup.timeoutMs },
      { timeoutMs: setup.timeoutMs + 30_000, signal: setup.signal }),
    isolate: () => isolateRemoteWorker(remote, request),
  };
}

function boundedWorkerRequest(remoteWorkerOptions: RemoteWorkerOptions): WorkerRequest {
  return <T>(operation: string, rawRequest: unknown, limits: RemoteRequestLimits) =>
    remoteWorkerOptions.remote.request<T>(operation, rawRequest, { timeoutMs: Math.min(limits.timeoutMs, remaining(remoteWorkerOptions)),
      signal: commandSignal(remoteWorkerOptions.signal, limits.signal) });
}

function commandSignal(run: AbortSignal | undefined, command: AbortSignal | undefined): AbortSignal | undefined {
  return run && command ? AbortSignal.any([run, command]) : command ?? run;
}

function remaining(remoteWorkerOptions: RemoteWorkerOptions): number {
  return Math.max(1, remoteWorkerOptions.deadlineMs - Date.now());
}

function remoteRunner(request: WorkerRequest): WorkerCommandRunner {
  return command => {
    const { input, signal, ...value } = command;
    return request<string>('run', { ...value, ...(input === undefined ? {} : { inputBase64: Buffer.from(input).toString('base64') }) },
      { timeoutMs: command.timeoutMs, signal });
  };
}

async function loadSource(source: string, remoteWorkerOptions: RemoteWorkerOptions, worker: Pick<Worker, 'workspace' | 'run'>): Promise<void> {
  const archive = join(remoteWorkerOptions.directory, 'source.tar');
  try {
    await remoteWorkerOptions.execute({ command: 'tar', args: ['-C', source, '-cf', archive, '.'], cwd: remoteWorkerOptions.directory,
      env: { PATH: remoteWorkerOptions.executablePath }, timeoutMs: Math.min(120_000, remaining(remoteWorkerOptions)), maxOutputBytes: 65_536,
      ...(remoteWorkerOptions.signal ? { signal: remoteWorkerOptions.signal } : {}) });
    if (statSync(archive).size > 512 * 1_048_576) throw Error('Remote source archive exceeds 512 MiB');
    await installSourceArchive(worker, { owner: remoteWorkerOptions.owner, localArchive: archive });
  } finally {
    rmSync(archive, { force: true });
  }
}

async function installSourceArchive({ workspace, run }: Pick<Worker, 'workspace' | 'run'>, { owner, localArchive }: { owner: string; localArchive: string }): Promise<void> {
  const repository = `${workspace}/repository`;
  await run({ command: 'mkdir', args: ['-p', repository, `${workspace}/user`], timeoutMs: 20_000, maxOutputBytes: 65_536 });
  const archivePath = `${workspace}/user/source-${owner}.tar`;
  await uploadChunks(run, archivePath, readFileSync(localArchive));
  try {
    await run({ command: 'tar', args: ['-xf', archivePath, '--no-same-owner', '-C', repository], timeoutMs: 120_000, maxOutputBytes: 65_536 });
  } finally {
    await run({ command: 'rm', args: ['--', archivePath], timeoutMs: 20_000, maxOutputBytes: 65_536 });
  }
}

async function uploadChunks(run: WorkerCommandRunner, archivePath: string, contents: Buffer): Promise<void> {
  // OpenShell 0.1.2 caps piped input at 4 MiB, below the transport frame limit.
  const chunkBytes = 1_048_576;
  const append = 'const fs=require("fs"); const out=fs.createWriteStream(process.argv[1],{flags:process.argv[2]});process.stdin.pipe(out);';
  for (let offset = 0; offset < contents.length; offset += chunkBytes) {
    await run({ command: 'node', args: ['-e', append, archivePath, offset === 0 ? 'wx' : 'a'],
      input: contents.subarray(offset, offset + chunkBytes), timeoutMs: 120_000, maxOutputBytes: 65_536 });
  }
}

async function isolateRemoteWorker(remote: RemoteSession, request: WorkerRequest) {
  const { address } = await request<{ address: string }>('isolate', {}, { timeoutMs: 60_000 });
  if (!isIPv4(address)) throw Error('Invalid remote isolation address');
  return {
    address: '127.0.0.1',
    async connect(port: number) {
      await remote.forward(address, port);
      await request('connect', { port }, { timeoutMs: 60_000 });
      return `http://${address}:${port}`;
    },
    async close() { await remote.request('seal', {}, { timeoutMs: 60_000 }); },
  };
}
