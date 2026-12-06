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

  subscribe(res: ServerResponse): () => void {
    this.clients.add(res);
    return () => {
      this.clients.delete(res);
    };
  }

  emit(type: ServerEventType, data: unknown): void {
    const payload = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of this.clients) {
      if (client.writableEnded) {
        this.clients.delete(client);
        continue;
      }
      try {
        client.write(payload);
      } catch {
        this.clients.delete(client);
      }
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
