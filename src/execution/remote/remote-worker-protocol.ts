import { gatewayTunnel } from './gateway-tunnel.js';
import type { RemoteReply, RemoteRequest, TunnelFrame } from './remote-frames.js';
import type { ExecutionTarget, Isolation, Worker, WorkerCommand, WorkerResources } from '../execution-target.js';

/** Dispatches worker provisioning, execution, isolation, gateway transport, and cleanup operations. */
export function remoteOperations(target: ExecutionTarget) {
  const operations = new RemoteWorkerOperations(target);
  return {
    close: () => operations.close(),
    receive: (frame: TunnelFrame) => operations.receive(frame),
    handle: (request: RemoteRequest) => operations.handle(request),
  };
}

class RemoteWorkerOperations {
  private worker: Worker | undefined;
  private isolation: Isolation | undefined;
  private tunnel: Awaited<ReturnType<typeof gatewayTunnel>> | undefined;
  private readonly active = new AbortController();
  private closing: Promise<void> | undefined;
  private closed = false;

  constructor(private readonly target: ExecutionTarget) {}

  close(): Promise<void> {
    return this.closing ??= this.teardown();
  }

  receive(frame: TunnelFrame): void {
    if (!this.tunnel) throw Error('Worker tunnel unavailable');
    this.tunnel.receive(frame);
  }

  async handle(request: RemoteRequest): Promise<RemoteReply> {
    try {
      if (!Number.isSafeInteger(request.id) || request.id < 1 || this.closed) throw Error('Invalid remote operation');
      const value = await this.dispatch(request);
      return value === undefined ? { id: request.id, ok: true } : { id: request.id, ok: true, value };
    } catch {
      return { id: request.id, ok: false };
    }
  }

  private async teardown(): Promise<void> {
    this.closed = true;
    this.active.abort();
    try {
      await this.isolation?.close();
    } finally {
      try { await this.tunnel?.close(); }
      finally { await this.target.close(); }
    }
  }

  private async dispatch({ operation, value }: RemoteRequest): Promise<unknown> {
    if (operation === 'provision') {
      if (this.worker) throw Error('Worker already provisioned');
      const resources = value as WorkerResources;
      this.worker = await this.target.provision(resources,
        // The run is recorded where it was started, not on the worker's machine.
        { signal: this.active.signal, deadlineMs: Date.now() + resources.timeoutSeconds * 1_000, record: false });
      return { workspace: this.worker.workspace };
    }
    if (operation === 'close') return this.close();
    if (!this.worker) throw Error('Worker unavailable');
    return this.dispatchWorker(this.worker, operation, value);
  }

  private async dispatchWorker(worker: Worker, operation: string, operationPayload: any): Promise<unknown> {
    const { signal } = this.active;
    switch (operation) {
      case 'run': return worker.run(decodeCommand(operationPayload, signal));
      case 'setup': return worker.setup(operationPayload.commands, { timeoutMs: operationPayload.timeoutMs, signal });
      case 'isolate': return this.isolate(worker);
      case 'forward': return this.forward(operationPayload);
      case 'connect':
        if (!this.isolation) throw Error('Worker not isolated');
        await this.isolation.connect(operationPayload.port);
        return;
      case 'seal':
        await this.isolation?.close();
        return;
      default: throw Error('Unknown remote operation');
    }
  }

  private async isolate(worker: Worker): Promise<{ address: string }> {
    if (this.isolation) throw Error('Worker already isolated');
    this.isolation = await worker.isolate();
    return { address: this.isolation.address };
  }

  private async forward(forwardAddress: { address: string; port: number }): Promise<void> {
    if (!this.isolation || this.tunnel || forwardAddress.address !== this.isolation.address || !validPort(forwardAddress.port))
      throw Error('Invalid isolated tunnel');
    this.tunnel = await gatewayTunnel(this.isolation.address, forwardAddress.port, process.stdout);
  }
}

function decodeCommand({ inputBase64, ...command }: WorkerCommand & { inputBase64?: string }, signal: AbortSignal): WorkerCommand {
  return { ...command, ...(inputBase64 === undefined ? {} : { input: Buffer.from(inputBase64, 'base64') }), signal };
}

function validPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65_535;
}
