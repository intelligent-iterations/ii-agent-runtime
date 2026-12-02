export const MAX_FRAME_BYTES = 16 * 1048576;

export interface RemoteRequest { id: number; operation: string; value?: any }
export interface RemoteReply { id: number; ok: boolean; value?: unknown }
export interface TunnelFrame { tunnel: number; kind: 'open' | 'data' | 'end'; data?: string }
