import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { resolveSpawnCommand } from './wrap.js';

export interface McpWrapOptions {
  glassboxUrl: string;
  sessionId?: string;
  agentName?: string;
  authToken?: string;
  command: string[];
}

interface PendingRpc {
  requestBody: unknown;
  startedAt: string;
  startedMs: number;
}

const MAX_PENDING_ENTRIES = 500;
const PENDING_TTL_MS = 5 * 60_000;

function pruneStalePending(map: Map<string, PendingRpc>, nowMs: number): void {
  if (map.size <= MAX_PENDING_ENTRIES) return;
  for (const [key, entry] of map.entries()) {
    if (nowMs - entry.startedMs > PENDING_TTL_MS || map.size > MAX_PENDING_ENTRIES) {
      map.delete(key);
    }
  }
}

/**
 * Transparent stdio JSON-RPC 2.0 MCP interceptor (`glassbox mcp-wrap -- <mcp-cmd>`).
 * Relays raw stdin/stdout bytes verbatim with zero framing corruption while
 * correlating bidirectional client<->server requests, responses, notifications,
 * and JSON-RPC batch frames asynchronously to Glassbox.
 */
export async function runMcpWrapCommand(opts: McpWrapOptions): Promise<number> {
  if (!opts.command.length) {
    console.error('Missing MCP server command. Usage: glassbox mcp-wrap -- <mcp-server-cmd> [args...]');
    return 1;
  }

  const baseUrl = opts.glassboxUrl.replace(/\/+$/, '');
  const sessionId = opts.sessionId || `sess_mcp_${randomUUID().slice(0, 8)}`;
  const agentName = opts.agentName || `mcp:${path.basename(opts.command[0] || 'server')}`;

  // Separate pending maps by direction to avoid ID collisions between client and server requests
  const clientPending = new Map<string, PendingRpc>();
  const serverPending = new Map<string, PendingRpc>();
  const inflightPosts = new Set<Promise<void>>();
  let warnedIngestFailure = false;

  const warnIngestOnce = (reason: string): void => {
    if (warnedIngestFailure) return;
    warnedIngestFailure = true;
    console.error(
      `[glassbox mcp-wrap] Warning: failed to send MCP telemetry to ${baseUrl}/api/ingest/mcp (${reason}). Relaying stdio normally.`,
    );
  };

  const postMcpTrace = (payload: {
    durationMs: number;
    startedAt: string;
    requestBody: unknown;
    responseBody: unknown;
    tags?: string[];
  }): void => {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
    };
    if (opts.authToken) {
      headers.authorization = `Bearer ${opts.authToken}`;
    }

    const p = fetch(`${baseUrl}/api/ingest/mcp`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        sessionId,
        agentName,
        ...payload,
      }),
      signal: AbortSignal.timeout(2500),
    })
      .then((res) => {
        if (!res.ok) {
          warnIngestOnce(`HTTP ${res.status}`);
        }
      })
      .catch((err: unknown) => {
        warnIngestOnce((err as Error)?.message || 'unreachable');
      })
      .finally(() => {
        inflightPosts.delete(p);
      });

    inflightPosts.add(p);
  };

  const handleRpcObject = (msg: Record<string, unknown>, direction: 'c2s' | 's2c'): void => {
    const nowMs = Date.now();
    const startedAt = new Date(nowMs).toISOString();
    const hasMethod = typeof msg.method === 'string';
    const hasId = msg.id !== undefined && msg.id !== null;

    if (hasMethod) {
      // Evict cancelled request IDs so pending maps never leak
      if (msg.method === 'notifications/cancelled' && msg.params && typeof msg.params === 'object') {
        const reqId = (msg.params as Record<string, unknown>).requestId;
        if (reqId !== undefined && reqId !== null) {
          const cancelKey = String(reqId);
          clientPending.delete(cancelKey);
          serverPending.delete(cancelKey);
        }
      }

      if (hasId) {
        const targetMap = direction === 'c2s' ? clientPending : serverPending;
        targetMap.set(String(msg.id), {
          requestBody: msg,
          startedAt,
          startedMs: nowMs,
        });
        pruneStalePending(targetMap, nowMs);
      } else {
        // JSON-RPC notification (client->server or server->client)
        postMcpTrace({
          durationMs: 1,
          startedAt,
          requestBody: msg,
          responseBody: {
            jsonrpc: '2.0',
            result: { notification: true, direction },
          },
          tags: direction === 's2c' ? ['mcp-server-notification'] : ['mcp-notification'],
        });
      }
      return;
    }

    // JSON-RPC response (no `method`, has `id`) -> correlate against opposite direction's pending requests
    if (hasId) {
      const key = String(msg.id);
      const sourceMap = direction === 's2c' ? clientPending : serverPending;
      const pending = sourceMap.get(key);
      if (pending) {
        sourceMap.delete(key);
        postMcpTrace({
          durationMs: Math.max(1, nowMs - pending.startedMs),
          startedAt: pending.startedAt,
          requestBody: pending.requestBody,
          responseBody: msg,
          tags: direction === 'c2s' ? ['mcp-server-request'] : undefined,
        });
      }
    }
  };

  const inspectJsonLine = (line: string, direction: 'c2s' | 's2c'): void => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const items = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of items) {
        if (item && typeof item === 'object' && !Array.isArray(item)) {
          handleRpcObject(item as Record<string, unknown>, direction);
        }
      }
    } catch {
      // Ignore non-JSON or partial non-RPC frames
    }
  };

  const [cmd, ...args] = opts.command;
  const resolved = resolveSpawnCommand(cmd!, args);
  const child = spawn(resolved.command, resolved.args, {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: process.env,
    windowsVerbatimArguments: resolved.windowsVerbatimArguments,
  });

  // Guard against EPIPE if child MCP server exits while host is still writing
  child.stdin.on('error', () => {});
  process.stdout.on('error', () => {});

  // Parent stdin -> Child stdin (verbatim byte relay + sideband line parser)
  let inBuf = '';
  const onStdinData = (chunk: Buffer | string) => {
    if (!child.stdin.destroyed && child.stdin.writable) {
      child.stdin.write(chunk);
    }
    inBuf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    const lines = inBuf.split(/\r?\n/);
    inBuf = lines.pop() ?? '';
    for (const line of lines) {
      inspectJsonLine(line, 'c2s');
    }
  };

  const onStdinEnd = () => {
    if (inBuf.trim()) {
      inspectJsonLine(inBuf, 'c2s');
      inBuf = '';
    }
    if (!child.stdin.destroyed) {
      child.stdin.end();
    }
  };

  process.stdin.on('data', onStdinData);
  process.stdin.on('end', onStdinEnd);

  // Child stdout -> Parent stdout (verbatim byte relay + sideband line parser)
  let outBuf = '';
  child.stdout.on('data', (chunk: Buffer | string) => {
    process.stdout.write(chunk);
    outBuf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    const lines = outBuf.split(/\r?\n/);
    outBuf = lines.pop() ?? '';
    for (const line of lines) {
      inspectJsonLine(line, 's2c');
    }
  });

  child.stdout.on('end', () => {
    if (outBuf.trim()) {
      inspectJsonLine(outBuf, 's2c');
      outBuf = '';
    }
  });

  const forwardSignal = (sig: NodeJS.Signals) => {
    if (!child.killed) {
      try {
        child.kill(sig);
      } catch {
        // ignore
      }
    }
  };
  const onSigInt = () => forwardSignal('SIGINT');
  const onSigTerm = () => forwardSignal('SIGTERM');
  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);

  const exitCode = await new Promise<number>((resolve) => {
    child.on('error', (err) => {
      console.error(`[glassbox mcp-wrap] Failed to spawn MCP server "${cmd}": ${err.message}`);
      resolve(1);
    });
    child.on('exit', (code, signal) => {
      if (signal) {
        resolve(signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 1);
      } else {
        resolve(code ?? 0);
      }
    });
  });

  process.off('SIGINT', onSigInt);
  process.off('SIGTERM', onSigTerm);
  process.stdin.off('data', onStdinData);
  process.stdin.off('end', onStdinEnd);
  process.stdin.pause();

  // Wait briefly for in-flight HTTP ingest posts to finish so no traces are lost
  if (inflightPosts.size > 0) {
    await Promise.race([
      Promise.allSettled(Array.from(inflightPosts)),
      new Promise((r) => setTimeout(r, 1500)),
    ]);
  }

  return exitCode;
}
