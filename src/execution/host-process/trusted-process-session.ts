import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { Transform } from 'node:stream';
import type { WorkerSession } from '../execution-target.js';
import { ProcessFailure, type ProcessRequest } from './trusted-process.js';

export interface ProcessSessionRequest extends Omit<ProcessRequest, 'input'> { maxInputBytes: number }

/** Bounded duplex command transport. Closing it does not prove sandbox removal. */
export async function openTrustedProcess(request: ProcessSessionRequest): Promise<WorkerSession> {
  validateSession(request);
  const child = spawn(request.command, request.args, { cwd: request.cwd, env: request.env,
    stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
  const session = new ProcessSession(child, request);
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', () => reject(new ProcessFailure('spawn', 'Process could not start')));
  });
  return {
    output: session.output, completion: session.completion,
    write: bytes => session.write(bytes), end: () => child.stdin.end(), close: () => session.close(),
  };
}

function validateSession(request: ProcessSessionRequest): void {
  if (request.signal?.aborted) throw new ProcessFailure('canceled', 'Process canceled');
  if (!Number.isSafeInteger(request.timeoutMs) || request.timeoutMs < 1 || request.timeoutMs > 7_200_000 ||
    [request.maxInputBytes, request.maxOutputBytes].some(value => !Number.isSafeInteger(value) || value < 1 || value > 268_435_456))
    throw Error('Invalid process session limits');
}

class ProcessSession {
  readonly output: Transform;
  readonly completion: Promise<{ exitCode: number }>;
  private inputBytes = 0;
  private outputBytes = 0;
  private failure: ProcessFailure | undefined;
  private ended = false;

  constructor(private readonly child: ChildProcessWithoutNullStreams, private readonly request: ProcessSessionRequest) {
    this.output = this.connectOutput(child);
    this.completion = this.waitForCompletion();
    // Close can await completion later without an unhandled rejection while the consumer reads stdout.
    void this.completion.catch(() => {});
  }

  async write(input: string | Buffer | Uint8Array): Promise<void> {
    if (this.ended || this.child.stdin.writableEnded || this.failure)
      throw this.failure ?? new ProcessFailure('input', 'Process input closed');
    const bytes = Buffer.from(input);
    this.inputBytes += bytes.length;
    if (this.inputBytes > this.request.maxInputBytes) {
      const error = new ProcessFailure('input', 'Process input limit exceeded');
      this.stop(error);
      throw error;
    }
    await new Promise<void>((resolve, reject) => this.child.stdin.write(bytes,
      error => error ? reject(new ProcessFailure('input', 'Process input interrupted')) : resolve()));
  }

  async close(): Promise<void> {
    if (!this.ended) this.stop(new ProcessFailure('canceled', 'Process canceled'));
    await this.completion.catch(() => {});
    this.output.destroy();
  }

  private stop(reason: ProcessFailure): void {
    this.failure ??= reason;
    try {
      if (this.child.pid && process.platform !== 'win32') process.kill(-this.child.pid, 'SIGKILL');
      else this.child.kill('SIGKILL');
    } catch { /* The process close event remains authoritative. */ }
  }

  private countOutput(chunk: Buffer): boolean {
    this.outputBytes += chunk.length;
    if (this.outputBytes <= this.request.maxOutputBytes) return true;
    this.stop(new ProcessFailure('output-limit', 'Process output limit exceeded'));
    return false;
  }

  private connectOutput(child: ChildProcessWithoutNullStreams): Transform {
    const output = new Transform({ transform: (chunk: Buffer, _encoding, callback) => {
      if (this.countOutput(chunk)) callback(null, chunk);
      else callback(this.failure);
    } });
    // A consumer may attach after spawn. Iteration and completion still expose the failure.
    output.on('error', () => {});
    child.stdout.pipe(output);
    child.stderr.on('data', chunk => this.countOutput(chunk));
    child.stdout.on('error', () => this.stop(new ProcessFailure('exit', 'Process output interrupted')));
    child.stdin.on('error', () => this.stop(new ProcessFailure('input', 'Process input interrupted')));
    return output;
  }

  private waitForCompletion(): Promise<{ exitCode: number }> {
    const { signal, timeoutMs } = this.request;
    const timer = setTimeout(() => this.stop(new ProcessFailure('deadline', 'Process deadline exceeded')), timeoutMs);
    const abort = () => this.stop(new ProcessFailure('canceled', 'Process canceled'));
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    return new Promise((resolve, reject) => {
      this.child.on('error', () => this.stop(new ProcessFailure('spawn', 'Process could not start')));
      this.child.once('close', (code, exitSignal) => {
        this.ended = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        if (this.failure || exitSignal || code === null) {
          const error = this.failure ?? new ProcessFailure('exit', 'Process interrupted');
          this.output.destroy(error);
          reject(error);
        } else {
          resolve({ exitCode: code });
        }
      });
    });
  }
}
