import { connect, type Socket } from 'node:net';
import type { Writable } from 'node:stream';
import type { TunnelFrame } from './remote-frames.js';

const MAX_TUNNELS = 64;
const MAX_SOCKET_BUFFER_BYTES = 4 * 1024 * 1024;

/** Each tunnel forwards bytes to the same host-local gateway socket. */
export class GatewayTunnels {
  private port: number | undefined;
  private readonly sockets = new Map<number, Socket>();

  constructor(private readonly output: Writable, private readonly running: () => boolean) {}

  bind(port: number): void {
    if (this.port || !Number.isInteger(port) || port < 1 || port > 65_535) throw Error('Invalid worker tunnel');
    this.port = port;
  }

  receive(frame: TunnelFrame): void {
    const { tunnel, kind } = frame;
    if (!Number.isSafeInteger(tunnel) || tunnel < 1 || !this.port) throw Error('Invalid tunnel frame');
    if (kind === 'open') {
      this.open(tunnel, this.port);
      return;
    }
    const socket = this.sockets.get(tunnel);
    if (!socket) return; // Frames may race local connection shutdown.
    if (kind === 'end') socket.end();
    else if (kind === 'data' && typeof frame.data === 'string') this.write(socket, frame.data);
    else throw Error('Invalid tunnel frame');
  }

  close(): void {
    for (const socket of this.sockets.values()) socket.destroy();
    this.sockets.clear();
  }

  private open(tunnel: number, port: number): void {
    if (this.sockets.has(tunnel) || this.sockets.size >= MAX_TUNNELS) throw Error('Invalid tunnel opening');
    const socket = connect(port, '127.0.0.1');
    this.sockets.set(tunnel, socket);
    socket.on('error', () => socket.destroy());
    socket.on('data', data => {
      if (this.send({ tunnel, kind: 'data', data: data.toString('base64') })) return;
      socket.pause();
      this.output.once('drain', () => socket.resume());
    });
    socket.once('close', () => {
      this.sockets.delete(tunnel);
      if (this.running()) this.send({ tunnel, kind: 'end' });
    });
  }

  private write(socket: Socket, text: string): void {
    const payloadBytes = Buffer.from(text, 'base64');
    if (socket.writableLength + payloadBytes.length > MAX_SOCKET_BUFFER_BYTES) socket.destroy();
    else socket.write(payloadBytes);
  }

  private send(frame: TunnelFrame): boolean {
    return this.output.write(JSON.stringify(frame) + '\n');
  }
}
