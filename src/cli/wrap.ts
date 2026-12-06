import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { ProxyMode } from '../core/types.js';
import { startServer, type GlassboxServerInstance } from '../server/index.js';

const C = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
};

export interface WrapOptions {
  port: number;
  host: string;
  dbPath: string;
  mode?: ProxyMode;
  agentName?: string;
  sessionId?: string;
  authToken?: string;
  command: string[];
}

async function isGlassboxRunning(baseUrl: string): Promise<boolean> {
  try {
    const res = await fetch(`${baseUrl}/api/health`, {
      signal: AbortSignal.timeout(1200),
    });
    if (!res.ok) return false;
    const data = (await res.json()) as { service?: string };
    return data.service === 'glassbox';
  } catch {
    return false;
  }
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

export async function runWrapCommand(opts: WrapOptions): Promise<number> {
  if (!opts.command.length) {
    console.error(`${C.red}Missing command to wrap.${C.reset}`);
    console.error(`Usage: ${C.cyan}glassbox wrap -- <command> [args...]${C.reset}`);
    console.error(`Example: ${C.dim}glassbox wrap -- python my_agent.py${C.reset}`);
    return 1;
  }

  const targetUrl = `http://${opts.host}:${opts.port}`;
  let ephemeralServer: GlassboxServerInstance | null = null;
  let proxyUrl = targetUrl;

  const alreadyRunning = await isGlassboxRunning(targetUrl);
  if (!alreadyRunning) {
    try {
      ephemeralServer = await startServer({
        port: opts.port,
        host: opts.host,
        dbPath: opts.dbPath,
        mode: opts.mode,
        authToken: opts.authToken,
      });
      proxyUrl = ephemeralServer.url;
    } catch {
      // Fallback to ephemeral free port if requested port was occupied by another service
      ephemeralServer = await startServer({
        port: 0,
        host: opts.host,
        dbPath: opts.dbPath,
        mode: opts.mode,
        authToken: opts.authToken,
      });
      proxyUrl = ephemeralServer.url;
    }
  }

  const sessionId = opts.sessionId || `sess_wrap_${randomUUID().slice(0, 8)}`;
  const agentName = opts.agentName || path.basename(opts.command[0] || 'wrapped-app');

  console.error(
    `${C.cyan}${C.bold}[glassbox wrap]${C.reset} Proxy ${C.green}${proxyUrl}${C.reset} ${
      alreadyRunning ? '(attached)' : '(auto-started)'
    } · session=${C.dim}${sessionId}${C.reset}`,
  );

  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    OPENAI_BASE_URL: `${proxyUrl}/v1`,
    OPENAI_API_BASE: `${proxyUrl}/v1`,
    ANTHROPIC_BASE_URL: proxyUrl,
    GEMINI_API_BASE_URL: proxyUrl,
    GOOGLE_GEMINI_BASE_URL: proxyUrl,
    OLLAMA_HOST: proxyUrl,
    OTEL_EXPORTER_OTLP_ENDPOINT: proxyUrl,
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `${proxyUrl}/v1/traces`,
    GLASSBOX_URL: proxyUrl,
    GLASSBOX_SESSION_ID: sessionId,
    GLASSBOX_AGENT: agentName,
  };

  const [cmd, ...args] = opts.command;
  const startedMs = Date.now();

  const exitCode = await new Promise<number>((resolve) => {
    const child = spawn(cmd!, args, {
      stdio: 'inherit',
      env: childEnv,
      shell: needsWindowsShell(cmd!),
    });

    child.on('error', (err) => {
      console.error(`${C.red}[glassbox wrap] Failed to launch "${cmd}": ${err.message}${C.reset}`);
      resolve(1);
    });

    child.on('exit', (code, signal) => {
      if (signal) {
        resolve(1);
      } else {
        resolve(code ?? 0);
      }
    });
  });

  const elapsedMs = Date.now() - startedMs;

  // Print post-run telemetry summary
  try {
    const headers: Record<string, string> = {};
    if (opts.authToken) {
      headers.authorization = `Bearer ${opts.authToken}`;
    }
    const res = await fetch(`${proxyUrl}/api/analytics`, {
      headers,
      signal: AbortSignal.timeout(1500),
    });
    if (res.ok) {
      const data = (await res.json()) as {
        totals: {
          totalTraces: number;
          totalCostUsd: number;
          totalInputTokens: number;
          totalOutputTokens: number;
        };
      };
      console.error('');
      console.error(
        `${C.cyan}${C.bold}[glassbox wrap]${C.reset} Exited (${exitCode}) in ${elapsedMs}ms · DB Traces: ${data.totals.totalTraces} · Total Cost: ${C.green}$${data.totals.totalCostUsd.toFixed(5)}${C.reset} · Tokens: ${(data.totals.totalInputTokens + data.totals.totalOutputTokens).toLocaleString()}`,
      );
      console.error(
        `${C.dim}  Inspect in Studio: glassbox start --db "${opts.dbPath}"${C.reset}`,
      );
    }
  } catch {
    // non-fatal telemetry summary error
  }

  if (ephemeralServer) {
    await ephemeralServer.close();
  }

  return exitCode;
}
