import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseOtlpTracesPayload } from '../core/otlp-ingest.js';
import { verifyAuthToken } from '../core/security.js';
import type { ProxyMode } from '../core/types.js';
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

export async function startServer(
  options: StartServerOptions = {},
): Promise<GlassboxServerInstance> {
  const host = options.host ?? '127.0.0.1';
  const requestedPort = options.port ?? Number(process.env.PORT || 4318);
  const dbPath =
    options.dbPath ?? path.resolve(process.cwd(), '.glassbox', 'glassbox.db');
  const webDistDir = options.webDistDir ?? resolveDefaultWebDist();
  const effectiveAuthToken =
    options.authToken ?? process.env.GLASSBOX_AUTH_TOKEN ?? undefined;
  const authRequired = Boolean(effectiveAuthToken && effectiveAuthToken.trim());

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

  const bus = new TraceEventBus();
  const breakpoints = new BreakpointManager();

  const server = http.createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
      const method = (req.method || 'GET').toUpperCase();

      // Native OpenTelemetry OTLP/HTTP JSON Receiver (`POST /v1/traces`)
      if (reqUrl.pathname === '/v1/traces' && method === 'POST') {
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
        let payload: unknown = {};
        try {
          payload = JSON.parse(rawBuf.toString('utf8'));
        } catch {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid OTLP JSON payload' }));
          return;
        }
        const ingested = parseOtlpTracesPayload(payload);
        for (const trace of ingested) {
          persistTraceAndGuardrails(store, bus, trace, settings);
        }
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'x-glassbox-ingested-spans': String(ingested.length),
        });
        res.end(JSON.stringify({ partialSuccess: {}, ingestedSpans: ingested.length }));
        return;
      }

      if (isProxyPath(reqUrl.pathname)) {
        await handleProxyRequest(req, res, reqUrl, store, bus, breakpoints);
        return;
      }

      if (reqUrl.pathname.startsWith('/api')) {
        const isPublicApi =
          reqUrl.pathname === '/api/health' || method === 'OPTIONS';
        if (
          authRequired &&
          !isPublicApi &&
          !verifyAuthToken(req, reqUrl, effectiveAuthToken)
        ) {
          res.writeHead(401, { 'content-type': 'application/json; charset=utf-8' });
          res.end(
            JSON.stringify({
              error:
                'Unauthorized. Supply Authorization: Bearer <token> or x-glassbox-token header.',
              authRequired: true,
            }),
          );
          return;
        }

        await handleApiRequest(req, res, reqUrl, store, bus, breakpoints, authRequired);
        return;
      }

      const served = serveStaticAsset(webDistDir, reqUrl.pathname, res);
      if (!served) {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('Not found');
      }
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
      }
      res.end(JSON.stringify({ error: (err as Error).message }));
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
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
  };

  return { server, url, port: actualPort, store, bus, breakpoints, authRequired, close };
}
