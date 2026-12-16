import type { RunContextRecorder } from '../telemetry/run-context.js';

/** The worker's network once isolated: it reaches only `address`, and only after `connect`. */
export interface Isolation { address: string; connect(port: number): Promise<string | void>; close(): Promise<void> }
export interface SetupResult { label: string; exitCode: number; seconds: number; timedOut: boolean }
/** A bounded command inside the worker. Host paths, environment and provider handles stay in the adapter. */
export interface WorkerCommand {
  command: string;
  args: string[];
  input?: string | Buffer;
  timeoutMs: number;
  maxOutputBytes: number;
  signal?: AbortSignal;
}
export type WorkerCommandRunner = (request: WorkerCommand) => Promise<string>;
/** A duplex command's bounded transport; target.close() owns sandbox cleanup. */
export interface WorkerSession {
  readonly output: AsyncIterable<Uint8Array>;
  readonly completion: Promise<{ exitCode: number }>;
  write(input: Uint8Array): Promise<void>;
  end(): void;
  close(): Promise<void>;
}
export interface WorkerSessionCommand extends Omit<WorkerCommand, 'input'> { maxInputBytes: number }
export interface Worker {
  /** Absolute writable root provided by the target. */
  readonly workspace: string;
  /** Runs as the unprivileged workload identity, with input on stdin and bounded output. */
  run: WorkerCommandRunner;
  /** Optional bounded duplex transport. Unsupported targets must not emulate it with a host shell. */
  open?(request: WorkerSessionCommand): Promise<WorkerSession>;
  /** Copies the supplied directory into the worker's workspace. */
  load(directory: string): Promise<void>;
  /** Installs dependencies with internet access. Runs before workload credentials are issued, and returns with setup networking sealed. */
  setup(commands: string[], options: { timeoutMs: number; signal: AbortSignal }): Promise<Omit<SetupResult, 'label'>>;
  isolate(): Promise<Isolation>;
}
/** Agent resources enforced by the explicitly selected execution target. */
export interface WorkerResources { diskGiB?: number; userNamespaces?: boolean; image: string; cpu: number; memoryMiB: number; timeoutSeconds: number; configurationDigest: string }
/** The caller's Run deadline and cancellation apply to acquisition, not final cleanup. */
export interface ExecutionContext {
  deadlineMs: number;
  signal: AbortSignal;
  /**
   * Where the target records its placement and deployment steps, from validation to teardown. Left out, that is the run
   * the target works in, or a run of its own. `false` records nothing.
   */
  record?: RunContextRecorder | false | undefined;
}
export interface ExecutionTarget { provision(resources: WorkerResources, context?: ExecutionContext): Promise<Worker>; close(): Promise<void> }

export class UnsupportedPipelineTarget extends Error {
  constructor(readonly setting: string, readonly value: unknown) { super(`No pipeline adapter for ${setting} ${JSON.stringify(value)}`); }
}
