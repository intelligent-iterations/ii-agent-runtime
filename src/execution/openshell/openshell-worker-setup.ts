import type { ExecutionContext, Worker, WorkerCommand } from '../execution-target.js';
import { ProcessFailure } from '../host-process/trusted-process.js';
import { openSetupProxy } from './openshell-setup-proxy.js';
import { SETUP_BASELINE, SETUP_EXECUTE, SETUP_KILL } from './openshell-setup-scripts.js';

type SetupOptions = Parameters<Worker['setup']>[1];
type SetupResult = Awaited<ReturnType<Worker['setup']>>;
interface SetupWorker {
  address: string;
  context: ExecutionContext | undefined;
  run(request: WorkerCommand, cleanup?: boolean): Promise<string>;
  exposeProxy(port: number): Promise<void>;
  seal(cleanup: boolean): Promise<void>;
}

/** Run dependency setup, then remove its processes and restore the sealed policy. */
export async function runOpenShellSetup(commands: string[], options: SetupOptions, worker: SetupWorker): Promise<SetupResult> {
  const started = Date.now();
  const baseline = await worker.run({ command: 'node', args: ['-e', SETUP_BASELINE], timeoutMs: 10_000,
    maxOutputBytes: 65_536, signal: options.signal });
  const proxy = await openSetupProxy(worker.address, options.signal);
  let cleanup = false;
  try {
    await worker.exposeProxy(proxy.port);
    return await executeSetup(commands, { options, started, proxy: proxy.url }, worker);
  } catch (error) {
    cleanup = true;
    throw error;
  } finally {
    proxy.close();
    await restoreAfterSetup(worker, baseline, cleanup || interrupted(options, worker.context));
  }
}

async function executeSetup(commands: string[], { options, started, proxy }: {
  options: SetupOptions; started: number; proxy: string;
}, worker: SetupWorker): Promise<SetupResult> {
  const seconds = () => Math.round((Date.now() - started) / 1_000);
  try {
    const setupResult = JSON.parse(await worker.run({ command: 'node', args: ['-e', SETUP_EXECUTE],
      input: JSON.stringify({ commands, proxy }), timeoutMs: options.timeoutMs, maxOutputBytes: 65_536, signal: options.signal }));
    const exitCode = setupExit(setupResult);
    return { exitCode, seconds: seconds(), timedOut: false };
  } catch (error) {
    if (!(error instanceof ProcessFailure) || error.kind !== 'deadline') throw error;
    return { exitCode: -1, seconds: seconds(), timedOut: true };
  }
}

async function restoreAfterSetup(worker: SetupWorker, baseline: string, cleanup: boolean): Promise<void> {
  const stopped = await worker.run({ command: 'node', args: ['-e', SETUP_KILL], input: baseline, timeoutMs: 10_000,
    maxOutputBytes: 65_536 }, cleanup);
  if (stopped !== 'sealed') throw Error('OpenShell setup process cleanup unconfirmed');
  await worker.seal(cleanup);
}

export function assertOpenShellSetup(commands: string[], timeoutMs: number): void {
  if (!commands.length || commands.length > 100 || commands.some(invalidSetupCommand)) throw Error('Invalid setup commands');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw Error('Invalid setup timeout');
}

function invalidSetupCommand(command: string): boolean {
  return !command || command.length > 65_536 || /[\0\r\n]/.test(command);
}

function setupExit(processResult: { exitCode: number; outputLimit: boolean }): number {
  if (!Number.isSafeInteger(processResult.exitCode) || processResult.exitCode < -1 || processResult.exitCode > 255 || typeof processResult.outputLimit !== 'boolean')
    throw Error('Invalid setup result');
  if (processResult.outputLimit) throw new ProcessFailure('output-limit', 'Setup log exceeded its output limit');
  return processResult.exitCode;
}

function interrupted(setup: SetupOptions, context: ExecutionContext | undefined): boolean {
  return setup.signal.aborted || !!context?.signal.aborted || Date.now() >= (context?.deadlineMs ?? Infinity);
}
