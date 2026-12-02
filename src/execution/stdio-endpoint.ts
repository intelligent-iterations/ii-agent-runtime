import { chmodSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { createServer, type Server, type Socket } from 'node:net';
import { requireDirectory } from '../configuration/artifact-files.js';
import { UnsupportedPipelineTarget, type Worker, type WorkerSession, type WorkerSessionCommand } from './execution-target.js';

// Runs in the trusted caller's process environment; only protocol bytes cross
// the socket. It neither reads credentials nor forwards environment variables.
const CLIENT = `
const net = require('node:net');
const socket = net.createConnection({path:process.argv[1],allowHalfOpen:true});
socket.on('error', () => { process.exitCode=1; process.stdin.destroy(); });
socket.on('close', () => process.stdin.destroy());
socket.on('end', () => { process.stdin.destroy(); socket.end(); });
process.stdin.on('error', () => { process.exitCode=1; socket.destroy(); });
process.stdout.on('error', () => socket.destroy());
process.stdin.pipe(socket); socket.pipe(process.stdout);
`;

export interface WorkerStdioEndpoint {
  /** Executable and argv for a trusted harness's stdio executor configuration. */
  command: string;
  args: string[];
  completion: Promise<{ exitCode: number }>;
  close(): Promise<void>;
}

interface EndpointDirectory { directory: string; path: string; owner: string }
type WorkerOpen = NonNullable<Worker['open']>;

/** One private, single-use local connection to a bounded worker command. */
export async function openWorkerStdioEndpoint(worker: Pick<Worker, 'open'>, command: WorkerSessionCommand,
  options: { parent: string }): Promise<WorkerStdioEndpoint> {
  if (!worker.open) throw new UnsupportedPipelineTarget('worker.open', 'duplex-command-unavailable');
  validateCommand(command);
  const address = createEndpointDirectory(options.parent);
  const service = new WorkerEndpoint(address, command, worker.open.bind(worker));
  await service.listen();
  return { command: process.execPath, args: ['-e', CLIENT, address.path],
    completion: service.completion, close: () => service.close() };
}

function validateCommand(command: WorkerSessionCommand): void {
  if (command.signal?.aborted) throw Error('Worker endpoint canceled');
  if (!Number.isSafeInteger(command.timeoutMs) || command.timeoutMs < 1 || command.timeoutMs > 7_200_000)
    throw Error('Invalid endpoint deadline');
}

function createEndpointDirectory(socketParentDirectory: string): EndpointDirectory {
  const owner = randomBytes(16).toString('hex');
  const directory = join(requireDirectory(socketParentDirectory), `stdio-${owner}`);
  const path = join(directory, 'socket');
  // Darwin's Unix socket pathname limit is smaller than Linux's.
  if (Buffer.byteLength(path) > 100) throw Error('Worker endpoint path exceeds Unix socket limit');
  mkdirSync(directory, { mode: 0o700 });
  writeFileSync(join(directory, '.owner'), owner, { flag: 'wx', mode: 0o600 });
  return { directory, path, owner };
}

class WorkerEndpoint {
  private readonly endpointResult = Promise.withResolvers<{ exitCode: number }>();
  readonly completion = this.endpointResult.promise;
  private readonly abort = new AbortController();
  private readonly signal: AbortSignal;
  private readonly deadline: number;
  private readonly timer: ReturnType<typeof setTimeout>;
  private readonly server: Server;
  private connection: Socket | undefined;
  private active: Promise<void> | undefined;
  private closing: Promise<void> | undefined;

  constructor(private readonly address: EndpointDirectory, private readonly command: WorkerSessionCommand, private readonly open: WorkerOpen) {
    this.signal = command.signal ? AbortSignal.any([command.signal, this.abort.signal]) : this.abort.signal;
    void this.completion.catch(() => {});
    this.deadline = Date.now() + command.timeoutMs;
    this.server = createServer({ allowHalfOpen: true }, socket => this.accept(socket));
    this.signal.addEventListener('abort', this.canceled, { once: true });
    this.timer = setTimeout(() => this.abort.abort(), command.timeoutMs);
  }

  async listen(): Promise<void> {
    try {
      await new Promise<void>((resolve, reject) => {
        this.server.once('error', reject);
        this.server.listen(this.address.path, resolve);
      });
      this.server.removeAllListeners('error');
      this.server.on('error', () => this.abort.abort());
      chmodSync(this.address.path, 0o600);
    } catch {
      clearTimeout(this.timer);
      this.abort.abort();
      this.signal.removeEventListener('abort', this.canceled);
      // An unsuccessful bind owns no socket. Keep unrecognized directory contents.
      cleanupFiles(this.address);
      throw Error('Worker endpoint could not listen');
    }
  }

  close(): Promise<void> {
    return this.closing ??= this.teardown();
  }

  private accept(socket: Socket): void {
    if (this.connection || this.signal.aborted) {
      socket.destroy();
      return;
    }
    this.connection = socket;
    socket.on('error', () => {});
    this.active = this.transport(socket);
    void this.active.catch(() => this.endpointResult.reject(Error('Worker command transport cleanup failed')));
  }

  private async transport(socket: Socket): Promise<void> {
    let session: WorkerSession | undefined;
    try {
      session = await this.open({ ...this.command, timeoutMs: Math.max(1, this.deadline - Date.now()), signal: this.signal });
      const input = forwardInput(socket, session);
      const output = forwardOutput(socket, session);
      // Close the peer on failure to unblock the other direction.
      const interrupted = () => { socket.destroy(); this.abort.abort(); };
      void input.catch(interrupted);
      void output.catch(interrupted);
      const workerExit = await session.completion;
      await Promise.all([input, output]);
      this.endpointResult.resolve(workerExit);
    } catch {
      this.endpointResult.reject(Error('Worker command transport failed'));
    } finally {
      socket.destroy();
      await session?.close();
    }
  }

  private canceled = (): void => {
    this.connection?.destroy();
    this.endpointResult.reject(Error('Worker endpoint canceled or expired'));
  };

  private async teardown(): Promise<void> {
    clearTimeout(this.timer);
    this.abort.abort();
    const stopped = new Promise<void>((resolve, reject) =>
      this.server.close(error => error ? reject(Error('Worker endpoint listener cleanup failed')) : resolve()));
    this.connection?.destroy();
    await this.active;
    await stopped;
    this.signal.removeEventListener('abort', this.canceled);
    cleanupFiles(this.address);
  }
}

async function forwardInput(socket: Socket, session: WorkerSession): Promise<void> {
  for await (const chunk of socket.iterator({ destroyOnReturn: false })) await session.write(chunk);
  session.end();
}

async function forwardOutput(socket: Socket, session: WorkerSession): Promise<void> {
  for await (const chunk of session.output) {
    await new Promise<void>((resolve, reject) =>
      socket.write(chunk, error => error ? reject(Error('Worker endpoint output interrupted')) : resolve()));
  }
  socket.end();
}

function cleanupFiles({ directory, owner }: EndpointDirectory): void {
  const marker = join(directory, '.owner');
  if (realpathSync(directory) !== directory || readFileSync(marker, 'utf8') !== owner ||
      readdirSync(directory).some(name => name !== '.owner')) throw Error('Worker endpoint cleanup unconfirmed');
  unlinkSync(marker);
  rmdirSync(directory);
}
