import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { parseOtlpTracesPayload } from '../core/otlp-ingest.js';
import { redactJson } from '../core/redactor.js';
import { verifyAuthToken } from '../core/security.js';
import type { GlassboxSettings, ProxyMode, TraceRecord } from '../core/types.js';
import { GlassboxStore } from '../db/store.js';
import { handleApiRequest } from './api.js';
import { BreakpointManager } from './breakpoints.js';
import { TraceEventBus } from './events.js';
import {
  handleProxyRequest,
  isProxyPath,
  PayloadTooLargeError,
  persistTraceAndGuardrails,
  readRawBody,
} from './proxy.js';
import { serveStaticAsset } from './static.js';

export interface StartServerOptions {
  port?: number;
  host?: string;
  dbPath?: string;
  mode?: ProxyMode;
  webDistDir?: string;
  authToken?: string;
  /** Default session ID applied when proxied requests omit `x-glassbox-session` (used by `glassbox wrap`). */
  defaultSessionId?: string;
  /** Default agent name applied when proxied requests omit `x-glassbox-agent` (used by `glassbox wrap`). */
  defaultAgentName?: string;
}

export interface GlassboxServerInstance {
  server: http.Server;
  url: string;
  port: number;
  store: GlassboxStore;
  bus: TraceEventBus;
  breakpoints: BreakpointManager;
  authRequired: boolean;
  close: () => Promise<void>;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function resolveDefaultWebDist(): string {
  const candidates = [
    path.resolve(__dirname, '../web'),
    path.resolve(__dirname, '../../dist/web'),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(dir)) return dir;
  }
  return candidates[1]!;
}

function decompressOtlpBuffer(
  rawBuf: Buffer,
  contentEncoding: string | undefined,
  maxBytes: number,
): { ok: true; data: Buffer } | { ok: false; statusCode: number; error: string } {
  if (!contentEncoding || rawBuf.length === 0) {
    return { ok: true, data: rawBuf };
  }
  const enc = contentEncoding.toLowerCase().trim();
  const limit = maxBytes > 0 ? maxBytes : 10 * 1024 * 1024;
  try {
    if (enc === 'gzip' || enc === 'x-gzip') {
      return { ok: true, data: zlib.gunzipSync(rawBuf, { maxOutputLength: limit }) };
    }
    if (enc === 'deflate') {
      return { ok: true, data: zlib.inflateSync(rawBuf, { maxOutputLength: limit }) };
    }
    if (enc === 'identity') {
      return { ok: true, data: rawBuf };
    }
    return {
      ok: false,
      statusCode: 415,
      error: `Unsupported OTLP Content-Encoding "${contentEncoding}". Use gzip, deflate, or uncompressed JSON.`,
    };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ERR_BUFFER_TOO_LARGE' || err instanceof RangeError) {
      return {
        ok: false,
        statusCode: 413,
        error: `Decompressed OTLP payload exceeded maximum allowed size of ${Math.round((limit / (1024 * 1024)) * 10) / 10} MB.`,
      };
    }
    return {
      ok: false,
      statusCode: 400,
      error: `Failed to decompress OTLP (${enc}) payload: ${(err as Error).message}`,
    };
  }
}

function redactOtlpTrace(trace: TraceRecord, settings: GlassboxSettings): TraceRecord {
  if (!settings.redaction?.enabled) return trace;
  const payloadRedacted = redactJson(
    {
      systemPrompt: trace.systemPrompt,
      messages: trace.messages,
      tools: trace.tools,
      outputText: trace.outputText,
      outputThinking: trace.outputThinking,
      outputToolCalls: trace.outputToolCalls,
      errorMessage: trace.errorMessage,
    },
    settings.redaction,
  );
  const bodiesRedacted = redactJson(
    {
      requestHeaders: trace.requestHeaders,
      requestBody: trace.requestBody,
      responseBody: trace.responseBody,
    },
    settings.redaction,
  );
  const redactionCount =
    payloadRedacted.redactionCount > 0
      ? payloadRedacted.redactionCount
      : bodiesRedacted.redactionCount;
  const redactedCategories = Array.from(
    new Set(
      payloadRedacted.redactionCount > 0
        ? payloadRedacted.categories
        : bodiesRedacted.categories,
    ),
  );

  return {
    ...trace,
    systemPrompt: payloadRedacted.redacted.systemPrompt,
    messages: payloadRedacted.redacted.messages,
    tools: payloadRedacted.redacted.tools,
    outputText: payloadRedacted.redacted.outputText,
    outputThinking: payloadRedacted.redacted.outputThinking,
    outputToolCalls: payloadRedacted.redacted.outputToolCalls,
    errorMessage: payloadRedacted.redacted.errorMessage,
    requestHeaders: bodiesRedacted.redacted.requestHeaders,
    requestBody: bodiesRedacted.redacted.requestBody,
    responseBody: bodiesRedacted.redacted.responseBody,
    redactionCount,
    redactedCategories,
  };
}

export async function startServer(
  options: StartServerOptions = {},
): Promise<GlassboxServerInstance> {
  const host = options.host ?? '127.0.0.1';
  const requestedPort = options.port ?? Number(process.env.PORT || 4318);
  const dbPath =
    options.dbPath ?? path.resolve(process.cwd(), '.glassbox', 'glassbox.db');
  const webDistDir = options.webDistDir ?? resolveDefaultWebDist();
  const startupAuthToken =
    options.authToken ?? process.env.GLASSBOX_AUTH_TOKEN ?? undefined;
  const authRequired = Boolean(startupAuthToken && startupAuthToken.trim());

  const store = new GlassboxStore(dbPath);
  if (options.mode) {
    store.updateSettings({ proxyMode: options.mode });
  }
  if (authRequired) {
    const curSec = store.getSettings().security;
    if (!curSec.requireAuthToken) {
      store.updateSettings({ security: { ...curSec, requireAuthToken: true } });
    }
  }

  const getEffectiveAuthToken = (): string | undefined => {
    const raw = options.authToken ?? process.env.GLASSBOX_AUTH_TOKEN;
    return raw && raw.trim() ? raw.trim() : undefined;
  };

  const isAuthEnforced = (): boolean => {
    const token = getEffectiveAuthToken();
    if (!token) return false;
    return authRequired || Boolean(store.getSettings().security.requireAuthToken);
  };

  const sendUnauthorized = (res: http.ServerResponse) => {
    res.writeHead(401, { 'content-type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        error:
          'Unauthorized. Supply Authorization: Bearer <token> or x-glassbox-token header.',
        authRequired: true,
      }),
    );
  };

  const bus = new TraceEventBus();
  const breakpoints = new BreakpointManager();

  const server = http.createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
      const method = (req.method || 'GET').toUpperCase();
      const authActive = isAuthEnforced();
      const effectiveToken = getEffectiveAuthToken();

      // Native OpenTelemetry OTLP/HTTP JSON Receiver (`POST /v1/traces`)
      if (reqUrl.pathname === '/v1/traces' && method === 'POST') {
        if (authActive && !verifyAuthToken(req, reqUrl, effectiveToken, { allowQueryToken: false })) {
          sendUnauthorized(res);
          return;
        }

        const contentType = String(req.headers['content-type'] || '').toLowerCase();
        if (contentType.includes('protobuf')) {
          res.writeHead(415, { 'content-type': 'application/json; charset=utf-8' });
          res.end(
            JSON.stringify({
              error:
                'OTLP protobuf (application/x-protobuf) is not supported. Configure OTEL_EXPORTER_OTLP_PROTOCOL=http/json.',
            }),
          );
          return;
        }

        const settings = store.getSettings();
        let rawBuf: Buffer;
        try {
          rawBuf = await readRawBody(req, settings.security.maxBodyBytes);
        } catch (err) {
          if (err instanceof PayloadTooLargeError) {
            res.writeHead(413, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
            return;
          }
          throw err;
        }

        const contentEncoding =
          typeof req.headers['content-encoding'] === 'string'
            ? req.headers['content-encoding']
            : undefined;
        const decoded = decompressOtlpBuffer(
          rawBuf,
          contentEncoding,
          settings.security.maxBodyBytes,
        );
        if (!decoded.ok) {
          res.writeHead(decoded.statusCode, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: decoded.error }));
          return;
        }

        let payload: unknown = {};
        try {
          payload = JSON.parse(decoded.data.toString('utf8'));
        } catch {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid OTLP JSON payload' }));
          return;
        }
        const ingested = parseOtlpTracesPayload(payload, {
          customPricing: settings.customPricing,
        });
        for (const rawTrace of ingested) {
          const trace = redactOtlpTrace(rawTrace, settings);
          persistTraceAndGuardrails(store, bus, trace, settings, req.socket.localPort);
        }
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'x-glassbox-ingested-spans': String(ingested.length),
        });
        res.end(JSON.stringify({ partialSuccess: {}, ingestedSpans: ingested.length }));
        return;
      }

      if (isProxyPath(reqUrl.pathname)) {
        // Explicit `/proxy/*` forwarding is gated by auth token when auth is enabled
        if (
          reqUrl.pathname.startsWith('/proxy/') &&
          authActive &&
          !verifyAuthToken(req, reqUrl, effectiveToken, { allowQueryToken: false })
        ) {
          sendUnauthorized(res);
          return;
        }
        await handleProxyRequest(req, res, reqUrl, store, bus, breakpoints, {
          defaultSessionId: options.defaultSessionId,
          defaultAgentName: options.defaultAgentName,
        });
        return;
      }

      if (reqUrl.pathname.startsWith('/api')) {
        const isPublicApi =
          reqUrl.pathname === '/api/health' || method === 'OPTIONS';
        const allowQueryToken =
          reqUrl.pathname === '/api/stream' || reqUrl.pathname === '/api/export';
        if (
          authActive &&
          !isPublicApi &&
          !verifyAuthToken(req, reqUrl, effectiveToken, { allowQueryToken })
        ) {
          sendUnauthorized(res);
          return;
        }

        await handleApiRequest(req, res, reqUrl, store, bus, breakpoints, authActive);
        return;
      }

      const served = serveStaticAsset(webDistDir, reqUrl.pathname, res);
      if (!served) {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('Not found');
      }
    } catch (err) {
      if (!res.writableEnded && !res.destroyed) {
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json' });
        }
        res.end(JSON.stringify({ error: (err as Error).message }));
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(requestedPort, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : requestedPort;
  const url = `http://${host}:${actualPort}`;

  const close = async () => {
    breakpoints.cancelAll();
    bus.closeAll();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
  };

  return { server, url, port: actualPort, store, bus, breakpoints, authRequired, close };
}
