import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ProxyMode, UpstreamUrls } from '../core/types.js';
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

function quoteCmdArg(arg: string): string {
  if (!arg) return '""';
  if (!/[\s"&|<>^()]/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '\\"')}"`;
}

/**
 * Resolves Windows `.cmd`/`.bat` shims across PATH + PATHEXT so global npm/pip/uv
 * CLIs spawn cleanly without Node 22 DEP0190 `shell: true` warnings.
 */
export function resolveSpawnCommand(
  cmd: string,
  args: string[],
): { command: string; args: string[]; windowsVerbatimArguments?: boolean } {
  if (process.platform !== 'win32') {
    return { command: cmd, args };
  }

  const ext = path.extname(cmd).toLowerCase();
  const isBatch = ext === '.cmd' || ext === '.bat';
  if (ext === '.exe' || ext === '.com') {
    return { command: cmd, args };
  }

  let resolvedPath: string | null = isBatch ? cmd : null;
  if (!resolvedPath) {
    const pathext = (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD')
      .split(';')
      .map((e) => e.trim())
      .filter(Boolean);
    const hasSep = cmd.includes('\\') || cmd.includes('/');
    const searchDirs = hasSep
      ? ['']
      : (process.env.PATH || '').split(path.delimiter).filter(Boolean);

    outer: for (const dir of searchDirs) {
      const base = hasSep ? cmd : path.join(dir, cmd);
      if (ext) {
        if (fs.existsSync(base)) {
          resolvedPath = base;
          break;
        }
      } else {
        for (const pe of pathext) {
          const candidate = `${base}${pe}`;
          if (fs.existsSync(candidate)) {
            resolvedPath = candidate;
            break outer;
          }
        }
      }
    }
  }

  if (resolvedPath) {
    const lower = resolvedPath.toLowerCase();
    if (lower.endsWith('.exe') || lower.endsWith('.com')) {
      return { command: resolvedPath, args };
    }
    if (lower.endsWith('.cmd') || lower.endsWith('.bat')) {
      const comspec = process.env.ComSpec || 'cmd.exe';
      const cmdLine = `"${[quoteCmdArg(resolvedPath), ...args.map(quoteCmdArg)].join(' ')}"`;
      return {
        command: comspec,
        args: ['/d', '/s', '/c', cmdLine],
        windowsVerbatimArguments: true,
      };
    }
  }

  return { command: cmd, args };
}

function sanitizeCustomUpstream(
  rawUrl: string | undefined,
  proxyHost: string,
  proxyPort: number,
  stripTrailingV1 = false,
): string | undefined {
  if (!rawUrl || !rawUrl.trim()) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;

  const hostLower = parsed.hostname.toLowerCase();
  const isLoopback = hostLower === '127.0.0.1' || hostLower === 'localhost' || hostLower === '::1';
  const parsedPort = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80;
  // Never loop traffic back into Glassbox itself
  if ((isLoopback || hostLower === proxyHost.toLowerCase()) && parsedPort === proxyPort) {
    return undefined;
  }

  let cleaned = parsed.toString().replace(/\/+$/, '');
  if (stripTrailingV1 && /\/v1$/i.test(cleaned)) {
    cleaned = cleaned.replace(/\/v1$/i, '');
  }
  return cleaned;
}

function detectPreExistingUpstreams(
  env: NodeJS.ProcessEnv,
  proxyHost: string,
  proxyPort: number,
): Partial<UpstreamUrls> {
  const overrides: Partial<UpstreamUrls> = {};
  const openai = sanitizeCustomUpstream(
    env.OPENAI_BASE_URL || env.OPENAI_API_BASE,
    proxyHost,
    proxyPort,
    true,
  );
  if (openai) overrides.openai = openai;

  const anthropic = sanitizeCustomUpstream(
    env.ANTHROPIC_BASE_URL,
    proxyHost,
    proxyPort,
    false,
  );
  if (anthropic) overrides.anthropic = anthropic;

  const gemini = sanitizeCustomUpstream(
    env.GEMINI_API_BASE_URL || env.GOOGLE_GEMINI_BASE_URL || env.GEMINI_BASE_URL,
    proxyHost,
    proxyPort,
    false,
  );
  if (gemini) overrides.gemini = gemini;

  const ollama = sanitizeCustomUpstream(
    env.OLLAMA_HOST || env.OLLAMA_BASE_URL,
    proxyHost,
    proxyPort,
    false,
  );
  if (ollama) overrides.ollama = ollama;

  return overrides;
}

export async function runWrapCommand(opts: WrapOptions): Promise<number> {
  if (!opts.command.length) {
    console.error(`${C.red}Missing command to wrap.${C.reset}`);
    console.error(`Usage: ${C.cyan}glassbox wrap -- <command> [args...]${C.reset}`);
    console.error(`Example: ${C.dim}glassbox wrap -- python my_agent.py${C.reset}`);
    return 1;
  }

  const sessionId = opts.sessionId || `sess_wrap_${randomUUID().slice(0, 8)}`;
  const agentName = opts.agentName || path.basename(opts.command[0] || 'wrapped-app');

  const targetUrl = `http://${opts.host}:${opts.port}`;
  let ephemeralServer: GlassboxServerInstance | null = null;
  let proxyUrl = targetUrl;
  let activePort = opts.port;

  const alreadyRunning = await isGlassboxRunning(targetUrl);
  if (!alreadyRunning) {
    const startOpts = {
      port: opts.port,
      host: opts.host,
      dbPath: opts.dbPath,
      mode: opts.mode,
      authToken: opts.authToken,
      defaultSessionId: sessionId,
      defaultAgentName: agentName,
    };
    try {
      ephemeralServer = await startServer(startOpts);
      proxyUrl = ephemeralServer.url;
      activePort = ephemeralServer.port;
    } catch {
      // Fallback to ephemeral free port if requested port was occupied by another service
      ephemeralServer = await startServer({
        ...startOpts,
        port: 0,
      });
      proxyUrl = ephemeralServer.url;
      activePort = ephemeralServer.port;
    }

    // Preserve any non-loopback custom base URLs already configured in the user's shell
    const customUpstreams = detectPreExistingUpstreams(process.env, opts.host, activePort);
    if (Object.keys(customUpstreams).length > 0) {
      const currentUpstreams = ephemeralServer.store.getSettings().upstreams;
      ephemeralServer.store.updateSettings({
        upstreams: { ...currentUpstreams, ...customUpstreams },
      });
    }
  }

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
    GOOGLE_API_BASE_URL: proxyUrl,
    OLLAMA_HOST: proxyUrl,
    OTEL_EXPORTER_OTLP_ENDPOINT: proxyUrl,
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `${proxyUrl}/v1/traces`,
    OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json',
    GLASSBOX_URL: proxyUrl,
    GLASSBOX_SESSION_ID: sessionId,
    GLASSBOX_AGENT: agentName,
  };

  const [cmd, ...args] = opts.command;
  const resolved = resolveSpawnCommand(cmd!, args);
  const startedMs = Date.now();

  const exitCode = await new Promise<number>((resolve) => {
    const child = spawn(resolved.command, resolved.args, {
      stdio: 'inherit',
      env: childEnv,
      windowsVerbatimArguments: resolved.windowsVerbatimArguments,
    });

    const forwardSignal = (sig: NodeJS.Signals) => {
      if (!child.killed) {
        try {
          child.kill(sig);
        } catch {
          // ignore if child already exited
        }
      }
    };
    const onSigInt = () => forwardSignal('SIGINT');
    const onSigTerm = () => forwardSignal('SIGTERM');
    process.on('SIGINT', onSigInt);
    process.on('SIGTERM', onSigTerm);

    const cleanupSignals = () => {
      process.off('SIGINT', onSigInt);
      process.off('SIGTERM', onSigTerm);
    };

    child.on('error', (err) => {
      cleanupSignals();
      console.error(`${C.red}[glassbox wrap] Failed to launch "${cmd}": ${err.message}${C.reset}`);
      resolve(1);
    });

    child.on('exit', (code, signal) => {
      cleanupSignals();
      if (signal) {
        resolve(signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 1);
      } else {
        resolve(code ?? 0);
      }
    });
  });

  const elapsedMs = Date.now() - startedMs;

  // Print post-run session-scoped telemetry summary (falling back to DB totals if 0 session traces)
  try {
    const headers: Record<string, string> = {};
    if (opts.authToken) {
      headers.authorization = `Bearer ${opts.authToken}`;
    }

    const sessionRes = await fetch(
      `${proxyUrl}/api/sessions/${encodeURIComponent(sessionId)}`,
      { headers, signal: AbortSignal.timeout(1500) },
    );

    if (sessionRes.ok) {
      const wf = (await sessionRes.json()) as {
        session: {
          traceCount: number;
          totalCostUsd: number;
          totalTokens: number;
          warningCount: number;
          errorCount: number;
        };
        cacheHealth?: { brokenCount: number };
      };
      const warnSuffix =
        wf.session.warningCount > 0 ? ` · ${C.yellow}Warnings: ${wf.session.warningCount}${C.reset}` : '';
      const cacheSuffix =
        wf.cacheHealth && wf.cacheHealth.brokenCount > 0
          ? ` · ${C.yellow}Cache Breaks: ${wf.cacheHealth.brokenCount}${C.reset}`
          : '';
      console.error('');
      console.error(
        `${C.cyan}${C.bold}[glassbox wrap]${C.reset} Exited (${exitCode}) in ${elapsedMs}ms · Session Traces: ${wf.session.traceCount} · Cost: ${C.green}$${wf.session.totalCostUsd.toFixed(5)}${C.reset} · Tokens: ${wf.session.totalTokens.toLocaleString()}${warnSuffix}${cacheSuffix}`,
      );
      console.error(
        alreadyRunning
          ? `${C.dim}  Inspect in Studio: ${proxyUrl}${C.reset}`
          : `${C.dim}  Inspect in Studio: glassbox start --db "${opts.dbPath}"${C.reset}`,
      );
    } else {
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
          `${C.cyan}${C.bold}[glassbox wrap]${C.reset} Exited (${exitCode}) in ${elapsedMs}ms · Session Traces: 0 ${C.dim}(DB Total: ${data.totals.totalTraces} traces · $${data.totals.totalCostUsd.toFixed(5)})${C.reset}`,
        );
        console.error(
          alreadyRunning
            ? `${C.dim}  Inspect in Studio: ${proxyUrl}${C.reset}`
            : `${C.dim}  Inspect in Studio: glassbox start --db "${opts.dbPath}"${C.reset}`,
        );
      }
    }
  } catch {
    // non-fatal telemetry summary error
  }

  if (ephemeralServer) {
    await ephemeralServer.close();
  }

  return exitCode;
}
