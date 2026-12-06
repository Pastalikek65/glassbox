import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import readline from 'node:readline';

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

function needsWindowsShell(cmd: string): boolean {
  if (process.platform !== 'win32') return false;
  const lower = path.basename(cmd).toLowerCase();
  if (lower.endsWith('.cmd') || lower.endsWith('.bat')) return true;
  if (lower.endsWith('.exe')) return false;
  return new Set(['npm', 'npx', 'pnpm', 'pnpx', 'yarn', 'corepack', 'tsx', 'ts-node', 'uvx']).has(
    lower,
  );
}

/**
 * Transparent stdio JSON-RPC 2.0 MCP interceptor (`glassbox mcp-wrap -- <mcp-cmd>`).
 * Relays stdin/stdout frames byte-for-byte with zero corruption while forwarding
 * correlated request/response telemetry asynchronously to Glassbox.
 */
export async function runMcpWrapCommand(opts: McpWrapOptions): Promise<number> {
  if (!opts.command.length) {
    console.error('Missing MCP server command. Usage: glassbox mcp-wrap -- <mcp-server-cmd> [args...]');
    return 1;
  }

  const baseUrl = opts.glassboxUrl.replace(/\/+$/, '');
  const sessionId = opts.sessionId || `sess_mcp_${randomUUID().slice(0, 8)}`;
  const agentName = opts.agentName || `mcp:${path.basename(opts.command[0] || 'server')}`;
  const pendingById = new Map<string, PendingRpc>();
  const inflightPosts = new Set<Promise<void>>();

  const postMcpTrace = (payload: {
    durationMs: number;
    startedAt: string;
    requestBody: unknown;
    responseBody: unknown;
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
      .then(() => undefined)
      .catch(() => undefined)
      .finally(() => {
        inflightPosts.delete(p);
      });

    inflightPosts.add(p);
  };

  const [cmd, ...args] = opts.command;
  const child = spawn(cmd!, args, {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: process.env,
    shell: needsWindowsShell(cmd!),
  });

  // Parent stdin -> Child stdin (inspect JSON-RPC requests)
  const inRl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  inRl.on('line', (line) => {
    if (!child.stdin.destroyed && child.stdin.writable) {
      child.stdin.write(`${line}\n`);
    }
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) return;
    try {
      const msg = JSON.parse(trimmed) as Record<string, unknown>;
      if (typeof msg.method === 'string') {
        const nowMs = Date.now();
        const startedAt = new Date(nowMs).toISOString();
        if (msg.id !== undefined && msg.id !== null) {
          pendingById.set(String(msg.id), {
            requestBody: msg,
            startedAt,
            startedMs: nowMs,
          });
        } else {
          // JSON-RPC notification (no id) -> log immediately
          postMcpTrace({
            durationMs: 1,
            startedAt,
            requestBody: msg,
            responseBody: { jsonrpc: '2.0', result: { notification: true } },
          });
        }
      }
    } catch {
      // Ignore non-JSON frames
    }
  });

  inRl.on('close', () => {
    if (!child.stdin.destroyed) {
      child.stdin.end();
    }
  });

  // Child stdout -> Parent stdout (inspect JSON-RPC responses)
  const outRl = readline.createInterface({
    input: child.stdout,
    crlfDelay: Infinity,
  });

  outRl.on('line', (line) => {
    process.stdout.write(`${line}\n`);
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) return;
    try {
      const msg = JSON.parse(trimmed) as Record<string, unknown>;
      if (msg.id !== undefined && msg.id !== null) {
        const key = String(msg.id);
        const pending = pendingById.get(key);
        if (pending) {
          pendingById.delete(key);
          postMcpTrace({
            durationMs: Math.max(1, Date.now() - pending.startedMs),
            startedAt: pending.startedAt,
            requestBody: pending.requestBody,
            responseBody: msg,
          });
        }
      }
    } catch {
      // Ignore non-JSON frames
    }
  });

  const exitCode = await new Promise<number>((resolve) => {
    child.on('error', (err) => {
      console.error(`[glassbox mcp-wrap] Failed to spawn MCP server "${cmd}": ${err.message}`);
      resolve(1);
    });
    child.on('exit', (code, signal) => {
      resolve(signal ? 1 : (code ?? 0));
    });
  });

  // Wait briefly for in-flight HTTP ingest posts to finish so no traces are lost
  if (inflightPosts.size > 0) {
    await Promise.race([
      Promise.allSettled(Array.from(inflightPosts)),
      new Promise((r) => setTimeout(r, 1500)),
    ]);
  }

  return exitCode;
}
