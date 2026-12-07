import type { ServerResponse } from 'node:http';

export type ServerEventType =
  | 'trace'
  | 'trace_start'
  | 'trace_delta'
  | 'breakpoint_paused'
  | 'breakpoint_resolved'
  | 'settings'
  | 'seed'
  | 'eval_run'
  | 'alert'
  | 'prompt'
  | 'cleared';

export interface ServerEvent {
  type: ServerEventType;
  data: unknown;
}

export class TraceEventBus {
  private readonly clients = new Set<ServerResponse>();
  private readonly maxClients: number;
  private readonly maxBufferedBytes: number;

  constructor(maxClients = 100, maxBufferedBytes = 2 * 1024 * 1024) {
    this.maxClients = Math.max(1, maxClients);
    this.maxBufferedBytes = Math.max(64 * 1024, maxBufferedBytes);
  }

  get clientCount(): number {
    return this.clients.size;
  }

  subscribe(res: ServerResponse): () => void {
    // Evict oldest client if connection cap is exceeded
    while (this.clients.size >= this.maxClients) {
      const oldest = this.clients.values().next().value;
      if (!oldest) break;
      this.dropClient(oldest);
    }

    this.clients.add(res);
    const cleanup = () => {
      this.clients.delete(res);
    };
    res.once('close', cleanup);
    res.once('error', cleanup);
    return () => {
      res.off('close', cleanup);
      res.off('error', cleanup);
      this.clients.delete(res);
    };
  }

  emit(type: ServerEventType, data: unknown): void {
    if (this.clients.size === 0) return;
    const payload = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of this.clients) {
      if (client.writableEnded || client.destroyed) {
        this.clients.delete(client);
        continue;
      }
      // Drop stalled slow consumers before write buffers grow unbounded
      if (client.writableLength > this.maxBufferedBytes) {
        this.dropClient(client);
        continue;
      }
      try {
        client.write(payload);
      } catch {
        this.dropClient(client);
      }
    }
  }

  private dropClient(client: ServerResponse): void {
    this.clients.delete(client);
    try {
      if (!client.writableEnded && !client.destroyed) {
        client.end();
      }
    } catch {
      // ignore
    }
  }

  closeAll(): void {
    for (const client of this.clients) {
      try {
        client.end();
      } catch {
        // ignore
      }
    }
    this.clients.clear();
  }
}
