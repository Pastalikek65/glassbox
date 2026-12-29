import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { computeLineDiff } from '../core/diff.js';
import { evaluateAssertion, evaluateSuiteAgainstTraces } from '../core/evaluator.js';
import {
  exportTracesToHar,
  exportTracesToHtml,
  exportTracesToJsonl,
  exportTracesToMarkdown,
  exportTracesToOtlp,
} from '../core/exporter.js';
import { dispatchAlertWebhook } from '../core/guardrails.js';
import {
  parseProviderRequest,
  parseProviderResponse,
} from '../core/parsers/index.js';
import { listAllModelPricing } from '../core/pricing.js';
import { DEFAULT_REDACTION_CONFIG, redactText } from '../core/redactor.js';
import {
  isAllowedLocalCorsOrigin,
  validateProxyTargetUrlWithDns,
} from '../core/security.js';
import { createDemoSeedData } from '../core/seed.js';
import { estimateTokens } from '../core/tokenizer.js';
import type {
  BreakpointResolution,
  CassetteRecord,
  EvalMatrixCell,
  EvalMatrixResult,
  EvalMatrixTarget,
  EvalSuite,
  GlassboxSettings,
  NormalizedMessage,
  Provider,
  ReplayDiffResult,
  ReplayRequest,
  RetentionConfig,
  TraceRecord,
  TraceStatus,
} from '../core/types.js';
import { GLASSBOX_VERSION } from '../core/version.js';
import type { GlassboxStore } from '../db/store.js';
import type { BreakpointManager } from './breakpoints.js';
import type { TraceEventBus } from './events.js';
import {
  finalizeTrace,
  PayloadTooLargeError,
  persistTraceAndGuardrails,
  readRawBody,
} from './proxy.js';

class InvalidJsonBodyError extends Error {
  public readonly statusCode = 400;
  constructor(detail: string) {
    super(`Invalid JSON request body: ${detail}`);
    this.name = 'InvalidJsonBodyError';
  }
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  data: unknown,
  corsOrigin?: string,
): void {
  const headers: Record<string, string> = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  };
  if (corsOrigin) {
    headers['access-control-allow-origin'] = corsOrigin;
    headers.vary = 'Origin';
  }
  res.writeHead(statusCode, headers);
  res.end(JSON.stringify(data));
}

async function readJsonBody<T = Record<string, unknown>>(
  req: IncomingMessage,
  maxBytes?: number,
): Promise<T> {
  const buf = await readRawBody(req, maxBytes);
  const raw = buf.toString('utf8').trim();
  if (!raw) return {} as T;
  try {
    return JSON.parse(raw) as T;
  } catch (err) {
    throw new InvalidJsonBodyError((err as Error).message);
  }
}

export async function handleApiRequest(
  req: IncomingMessage,
  res: ServerResponse,
  urlObj: URL,
  store: GlassboxStore,
  bus: TraceEventBus,
  breakpoints?: BreakpointManager,
  authRequired = false,
): Promise<boolean> {
  const pathname = urlObj.pathname;
  const method = (req.method || 'GET').toUpperCase();

  if (!pathname.startsWith('/api')) {
    return false;
  }

  const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
  const originAllowed = isAllowedLocalCorsOrigin(originHeader, req.headers.host);
  const allowedCorsOrigin = originHeader && originAllowed ? originHeader : undefined;
  const maxBodyBytes = store.getSettings().security.maxBodyBytes;

  // CORS preflight — strictly restricted to localhost / same-origin (never wildcard '*')
  if (method === 'OPTIONS') {
    if (!originAllowed) {
      sendJson(res, 403, { error: 'Cross-origin preflight blocked by Glassbox CORS policy.' });
      return true;
    }
    const corsHeaders: Record<string, string> = {
      'access-control-allow-methods': 'GET, POST, PATCH, DELETE, OPTIONS',
      'access-control-allow-headers': 'content-type, authorization, x-glassbox-token',
      vary: 'Origin',
    };
    if (allowedCorsOrigin) {
      corsHeaders['access-control-allow-origin'] = allowedCorsOrigin;
    }
    res.writeHead(204, corsHeaders);
    res.end();
    return true;
  }

  // Block cross-origin state-changing requests (defends localhost dev server against CSRF)
  if (
    originHeader &&
    !originAllowed &&
    (method === 'POST' || method === 'PATCH' || method === 'PUT' || method === 'DELETE')
  ) {
    sendJson(res, 403, { error: 'Cross-origin mutating request blocked by Glassbox CSRF guard.' });
    return true;
  }

  if (allowedCorsOrigin) {
    res.setHeader('access-control-allow-origin', allowedCorsOrigin);
    res.setHeader('vary', 'Origin');
  }

  const reply = (statusCode: number, data: unknown) =>
    sendJson(res, statusCode, data, allowedCorsOrigin);

  try {
    // Health (fast O(1) count — no full-table analytics/sessions scan)
    if (pathname === '/api/health' && method === 'GET') {
      const settings = store.getSettings();
      reply(200, {
        ok: true,
        service: 'glassbox',
        version: GLASSBOX_VERSION,
        proxyMode: settings.proxyMode,
        totalTraces: store.countTraces(),
        authRequired,
        fts5Enabled: store.fts5Enabled,
        pendingBreakpoints: breakpoints ? breakpoints.listPending().length : 0,
      });
      return true;
    }

    // Live SSE Stream
    if (pathname === '/api/stream' && method === 'GET') {
      const sseHeaders: Record<string, string> = {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
      };
      if (allowedCorsOrigin) {
        sseHeaders['access-control-allow-origin'] = allowedCorsOrigin;
        sseHeaders.vary = 'Origin';
      }
      res.writeHead(200, sseHeaders);
      res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);
      const unsub = bus.subscribe(res);
      let cleaned = false;
      const heartbeat = setInterval(() => {
        if (!res.writableEnded && !res.destroyed) {
          try {
            res.write(': heartbeat\n\n');
          } catch {
            cleanupStream();
          }
        } else {
          cleanupStream();
        }
      }, 20_000);
      if (typeof heartbeat.unref === 'function') {
        heartbeat.unref();
      }
      const cleanupStream = () => {
        if (cleaned) return;
        cleaned = true;
        clearInterval(heartbeat);
        unsub();
      };
      req.once('close', cleanupStream);
      res.once('close', cleanupStream);
      res.once('error', cleanupStream);
      return true;
    }

    const period: { from?: string; until?: string } = {};
    if (method === 'GET' && (pathname === '/api/traces' || pathname === '/api/analytics')) {
      for (const key of ['from', 'until'] as const) {
        const value = urlObj.searchParams.get(key);
        if (value === null) continue;
        const timestamp = new Date(value);
        if (!Number.isFinite(timestamp.getTime()) || timestamp.toISOString() !== value) {
          reply(400, { error: 'Expected a UTC timestamp with milliseconds for ' + key });
          return true;
        }
        period[key] = value;
      }
      if (period.from && period.until && period.from >= period.until) {
        reply(400, { error: 'from must precede until' });
        return true;
      }
    }

    // Traces list & clear
    if (pathname === '/api/traces' && method === 'GET') {
      const sp = urlObj.searchParams;
      const rawLimit = sp.get('limit');
      const rawOffset = sp.get('offset');
      const parsedLimit = rawLimit !== null && rawLimit.trim() !== '' ? Number(rawLimit) : 100;
      const parsedOffset = rawOffset !== null && rawOffset.trim() !== '' ? Number(rawOffset) : 0;
      const limit = Number.isFinite(parsedLimit)
        ? Math.min(500, Math.max(1, Math.trunc(parsedLimit)))
        : 100;
      const offset = Number.isFinite(parsedOffset) ? Math.max(0, Math.trunc(parsedOffset)) : 0;
      const sortBy =
        (sp.get('sortBy') as 'started_at' | 'cost_usd' | 'duration_ms' | 'total_tokens' | null) ??
        undefined;
      const sortDir = (sp.get('sortDir') as 'asc' | 'desc' | null) ?? undefined;
      const result = store.listTraces({
        ...period,
        summary: sp.get('summary') === 'true',
        q: sp.get('q') ?? undefined,
        provider: (sp.get('provider') as Provider | 'all' | null) ?? undefined,
        model: sp.get('model') ?? undefined,
        status: (sp.get('status') as TraceStatus | 'all' | null) ?? undefined,
        sessionId: sp.get('sessionId') ?? undefined,
        hasWarnings: sp.get('hasWarnings') === 'true',
        replayedOnly: sp.get('replayedOnly') === 'true',
        starredOnly: sp.get('starredOnly') === 'true',
        sortBy,
        sortDir,
        limit,
        offset,
      });
      reply(200, { ...result, limit, offset });
      return true;
    }

    if (pathname === '/api/traces' && method === 'DELETE') {
      store.clearTraces();
      bus.emit('cleared', { resource: 'traces' });
      sendJson(res, 200, { ok: true });
      return true;
    }

    // Single trace
    const traceMatch = pathname.match(/^\/api\/traces\/([^/]+)$/);
    if (traceMatch) {
      const id = decodeURIComponent(traceMatch[1]!);
      if (method === 'GET') {
        const trace = store.getTrace(id);
        if (!trace) {
          sendJson(res, 404, { error: 'Trace not found' });
          return true;
        }
        sendJson(res, 200, trace);
        return true;
      }
      if (method === 'DELETE') {
        const deleted = store.deleteTrace(id);
        sendJson(res, deleted ? 200 : 404, deleted ? { ok: true } : { error: 'Trace not found' });
        return true;
      }
      if (method === 'PATCH') {
        const patch = await readJsonBody<{
          starred?: boolean;
          notes?: string;
          tags?: string[];
        }>(req);
        const updated = store.updateTraceMeta(id, patch);
        if (!updated) {
          sendJson(res, 404, { error: 'Trace not found' });
          return true;
        }
        sendJson(res, 200, updated);
        return true;
      }
    }

    // Sessions & Waterfall
    if (pathname === '/api/sessions' && method === 'GET') {
      sendJson(res, 200, { sessions: store.listSessions() }, allowedCorsOrigin);
      return true;
    }

    const sessionSummaryMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/summary$/);
    if (sessionSummaryMatch && method === 'GET') {
      const sessionId = decodeURIComponent(sessionSummaryMatch[1]!);
      const summary = store.getSessionSummary(sessionId);
      if (!summary) {
        sendJson(res, 404, { error: 'Session not found' }, allowedCorsOrigin);
        return true;
      }
      sendJson(res, 200, summary, allowedCorsOrigin);
      return true;
    }

    const sessionMatch = pathname.match(/^\/api\/sessions\/([^/]+)$/);
    if (sessionMatch && method === 'GET') {
      const sessionId = decodeURIComponent(sessionMatch[1]!);
      const waterfall = store.getSessionWaterfall(sessionId);
      if (!waterfall) {
        sendJson(res, 404, { error: 'Session not found' });
        return true;
      }
      sendJson(res, 200, waterfall);
      return true;
    }

    // Analytics
    if (pathname === '/api/analytics' && method === 'GET') {
      sendJson(res, 200, store.getAnalytics(period));
      return true;
    }

    // Diff two existing traces
    if (pathname === '/api/diff' && method === 'GET') {
      const baseId = urlObj.searchParams.get('baseId');
      const compareId = urlObj.searchParams.get('compareId');
      if (!baseId || !compareId) {
        sendJson(res, 400, { error: 'baseId and compareId query parameters are required' });
        return true;
      }
      const baseTrace = store.getTrace(baseId);
      const replayedTrace = store.getTrace(compareId);
      if (!baseTrace || !replayedTrace) {
        sendJson(res, 404, { error: 'One or both traces not found' });
        return true;
      }
      sendJson(res, 200, buildReplayDiffResult(baseTrace, replayedTrace));
      return true;
    }

    // Time-Travel Replay
    if (pathname === '/api/replay' && method === 'POST') {
      const body = await readJsonBody<ReplayRequest>(req);
      if (!body.sourceTraceId) {
        sendJson(res, 400, { error: 'sourceTraceId is required' });
        return true;
      }
      const baseTrace = store.getTrace(body.sourceTraceId);
      if (!baseTrace) {
        sendJson(res, 404, { error: 'Source trace not found' });
        return true;
      }

      const replayedTrace = await executeTimeTravelReplay(baseTrace, body, store);
      store.insertTrace(replayedTrace);
      bus.emit('trace', store.toTraceSummary(replayedTrace));

      sendJson(res, 200, buildReplayDiffResult(baseTrace, replayedTrace), allowedCorsOrigin);
      return true;
    }

    // Cassettes
    if (pathname === '/api/cassettes' && method === 'GET') {
      sendJson(res, 200, { cassettes: store.listCassettes() }, allowedCorsOrigin);
      return true;
    }
    if (pathname === '/api/cassettes/export' && method === 'GET') {
      const bundle = {
        format: 'glassbox-cassettes',
        version: 1,
        exportedAt: new Date().toISOString(),
        cassettes: store.listCassettes(),
      };
      const headersOut: Record<string, string> = {
        'content-type': 'application/json; charset=utf-8',
        'content-disposition': 'attachment; filename="glassbox-cassettes.json"',
        'cache-control': 'no-store',
      };
      if (allowedCorsOrigin) {
        headersOut['access-control-allow-origin'] = allowedCorsOrigin;
        headersOut.vary = 'Origin';
      }
      res.writeHead(200, headersOut);
      res.end(JSON.stringify(bundle, null, 2));
      return true;
    }
    if (pathname === '/api/cassettes/import' && method === 'POST') {
      const payload = await readJsonBody<unknown>(req, maxBodyBytes);
      let list: unknown[];
      if (Array.isArray(payload)) {
        list = payload;
      } else if (
        payload &&
        typeof payload === 'object' &&
        Array.isArray((payload as { cassettes?: unknown }).cassettes)
      ) {
        list = (payload as { cassettes: unknown[] }).cassettes;
      } else {
        sendJson(
          res,
          400,
          { error: 'Expected a JSON array of cassettes or an object with a cassettes[] array.' },
          allowedCorsOrigin,
        );
        return true;
      }
      const result = store.importCassettes(list as CassetteRecord[]);
      sendJson(res, 200, { ok: true, ...result }, allowedCorsOrigin);
      return true;
    }
    if (pathname === '/api/cassettes' && method === 'DELETE') {
      store.clearCassettes();
      sendJson(res, 200, { ok: true }, allowedCorsOrigin);
      return true;
    }
    const cassetteMatch = pathname.match(/^\/api\/cassettes\/([^/]+)$/);
    if (cassetteMatch && method === 'DELETE') {
      const deleted = store.deleteCassette(decodeURIComponent(cassetteMatch[1]!));
      sendJson(
        res,
        deleted ? 200 : 404,
        deleted ? { ok: true } : { error: 'Cassette not found' },
        allowedCorsOrigin,
      );
      return true;
    }

    // Eval Suites & Runs
    if (pathname === '/api/evals/suites' && method === 'GET') {
      sendJson(res, 200, { suites: store.listEvalSuites() });
      return true;
    }
    if (pathname === '/api/evals/suites' && method === 'POST') {
      const payload = await readJsonBody<Partial<EvalSuite>>(req);
      if (!payload.name || !Array.isArray(payload.cases)) {
        sendJson(res, 400, { error: 'Suite name and cases[] are required' });
        return true;
      }
      const now = new Date().toISOString();
      const suite: EvalSuite = {
        id: payload.id || `suite_${randomUUID().slice(0, 10)}`,
        name: payload.name,
        description: payload.description || '',
        createdAt: payload.createdAt || now,
        updatedAt: now,
        cases: payload.cases,
      };
      store.upsertEvalSuite(suite);
      sendJson(res, 201, suite);
      return true;
    }

    const suiteRunMatch = pathname.match(/^\/api\/evals\/suites\/([^/]+)\/run$/);
    if (suiteRunMatch && method === 'POST') {
      const suiteId = decodeURIComponent(suiteRunMatch[1]!);
      const suite = store.getEvalSuite(suiteId);
      if (!suite) {
        sendJson(res, 404, { error: 'Eval suite not found' });
        return true;
      }
      const traces = store.getAllTraces(500);
      const run = evaluateSuiteAgainstTraces(suite, traces);
      store.insertEvalRun(run);
      bus.emit('eval_run', run);
      sendJson(res, 200, run);
      return true;
    }

    const suiteDelMatch = pathname.match(/^\/api\/evals\/suites\/([^/]+)$/);
    if (suiteDelMatch && method === 'DELETE') {
      const deleted = store.deleteEvalSuite(decodeURIComponent(suiteDelMatch[1]!));
      sendJson(res, deleted ? 200 : 404, deleted ? { ok: true } : { error: 'Suite not found' });
      return true;
    }

    if (pathname === '/api/evals/runs' && method === 'GET') {
      sendJson(res, 200, { runs: store.listEvalRuns(50) });
      return true;
    }

    // Eval Comparison Matrix Arena
    if (pathname === '/api/evals/matrix' && method === 'POST') {
      const body = await readJsonBody<{
        suiteId?: string;
        targets?: EvalMatrixTarget[];
        simulate?: boolean;
      }>(req);
      if (!body.suiteId || !Array.isArray(body.targets) || body.targets.length === 0) {
        sendJson(res, 400, { error: 'suiteId and targets[] are required' });
        return true;
      }
      const suite = store.getEvalSuite(body.suiteId);
      if (!suite) {
        sendJson(res, 404, { error: 'Eval suite not found' });
        return true;
      }

      const matrix = await executeEvalMatrix(suite, body.targets, store, body.simulate !== false);
      sendJson(res, 200, matrix);
      return true;
    }

    // Interactive In-Flight Breakpoints
    if (pathname === '/api/breakpoints/pending' && method === 'GET') {
      sendJson(res, 200, { pending: breakpoints ? breakpoints.listPending() : [] });
      return true;
    }

    const bpResolveMatch = pathname.match(/^\/api\/breakpoints\/pending\/([^/]+)\/resolve$/);
    if (bpResolveMatch && method === 'POST') {
      if (!breakpoints) {
        sendJson(res, 503, { error: 'Breakpoint manager unavailable' }, allowedCorsOrigin);
        return true;
      }
      const id = decodeURIComponent(bpResolveMatch[1]!);
      const resolution = await readJsonBody<BreakpointResolution>(req, maxBodyBytes);
      if (!resolution.action || !['resume', 'mock', 'abort'].includes(resolution.action)) {
        sendJson(res, 400, { error: 'action must be resume | mock | abort' }, allowedCorsOrigin);
        return true;
      }
      if (
        resolution.modifiedStatusCode !== undefined &&
        (typeof resolution.modifiedStatusCode !== 'number' ||
          !Number.isFinite(resolution.modifiedStatusCode) ||
          resolution.modifiedStatusCode < 100 ||
          resolution.modifiedStatusCode > 599)
      ) {
        sendJson(
          res,
          400,
          { error: 'modifiedStatusCode must be a valid HTTP status code (100-599)' },
          allowedCorsOrigin,
        );
        return true;
      }
      const sanitizedResolution: BreakpointResolution = {
        action: resolution.action,
        ...(resolution.modifiedBody !== undefined ? { modifiedBody: resolution.modifiedBody } : {}),
        ...(resolution.modifiedStatusCode !== undefined
          ? { modifiedStatusCode: Math.trunc(resolution.modifiedStatusCode) }
          : {}),
        ...(resolution.mockStatusCode !== undefined
          ? { mockStatusCode: resolution.mockStatusCode }
          : {}),
        ...(resolution.mockBody !== undefined ? { mockBody: resolution.mockBody } : {}),
        ...(resolution.abortStatusCode !== undefined
          ? { abortStatusCode: resolution.abortStatusCode }
          : {}),
        ...(resolution.abortMessage !== undefined ? { abortMessage: resolution.abortMessage } : {}),
      };
      const resolved = breakpoints.resolve(id, sanitizedResolution);
      if (!resolved) {
        sendJson(
          res,
          404,
          { error: 'Pending breakpoint not found or already resolved' },
          allowedCorsOrigin,
        );
        return true;
      }
      sendJson(res, 200, { ok: true, id, action: sanitizedResolution.action }, allowedCorsOrigin);
      return true;
    }

    // Database Health, Retention Prune & Vacuum
    if (pathname === '/api/db/health' && method === 'GET') {
      sendJson(res, 200, store.getDbHealth());
      return true;
    }
    if (pathname === '/api/db/prune' && method === 'POST') {
      const body = await readJsonBody<Partial<RetentionConfig>>(req);
      const result = store.pruneTraces(body);
      bus.emit('cleared', { resource: 'traces_pruned', ...result });
      sendJson(res, 200, { ok: true, ...result, health: store.getDbHealth() });
      return true;
    }
    if (pathname === '/api/db/vacuum' && method === 'POST') {
      const result = store.vacuum();
      sendJson(res, 200, { ok: true, ...result, health: store.getDbHealth() });
      return true;
    }

    // Pricing Catalog (built-in + custom overrides)
    if (pathname === '/api/pricing' && method === 'GET') {
      sendJson(res, 200, {
        catalog: listAllModelPricing(),
        customPricing: store.getSettings().customPricing,
      });
      return true;
    }

    // Stdio MCP Ingest (used by `glassbox mcp-wrap -- <cmd>`)
    if (pathname === '/api/ingest/mcp' && method === 'POST') {
      const body = await readJsonBody<{
        sessionId?: string;
        agentName?: string;
        durationMs?: number;
        startedAt?: string;
        requestBody?: unknown;
        responseBody?: unknown;
        tags?: string[];
      }>(req);
      const settings = store.getSettings();
      const parsedReq = parseProviderRequest('mcp', body.requestBody ?? {}, '/mcp/stdio');
      const parsedRes = parseProviderResponse('mcp', body.responseBody ?? {}, false);
      const hasRpcError = Boolean(parsedRes.errorMessage);
      const trace = finalizeTrace({
        traceId: `tr_mcp_${randomUUID().slice(0, 10)}`,
        sessionId: body.sessionId || `sess_mcp_${randomUUID().slice(0, 8)}`,
        parentTraceId: null,
        agentName: body.agentName || 'mcp-stdio-client',
        provider: 'mcp',
        model: parsedReq.model,
        endpoint: '/mcp/stdio',
        method: 'STDIO',
        status: hasRpcError ? 'error' : 'ok',
        httpStatus: hasRpcError ? 500 : 200,
        streamed: false,
        cacheHit: false,
        chaosInjected: false,
        startedAt: body.startedAt || new Date().toISOString(),
        durationMs: Math.max(1, Number(body.durationMs) || 1),
        ttftMs: null,
        parsedReq,
        parsedRes,
        tags: [...(body.tags ?? []), 'mcp', 'mcp-stdio'],
        headers: { 'x-mcp-transport': 'stdio' },
        requestBody: body.requestBody ?? {},
        responseBody: body.responseBody ?? {},
        settings,
      });
      persistTraceAndGuardrails(store, bus, trace, settings, req.socket.localPort);
      sendJson(res, 201, trace);
      return true;
    }

    // Settings & Redaction Test
    if (pathname === '/api/settings' && method === 'GET') {
      sendJson(res, 200, store.getSettings());
      return true;
    }
    if (pathname === '/api/settings' && method === 'PATCH') {
      const patch = await readJsonBody<Partial<GlassboxSettings>>(req);
      const updated = store.updateSettings(patch);
      bus.emit('settings', updated);
      sendJson(res, 200, updated);
      return true;
    }
    if (pathname === '/api/redact/test' && method === 'POST') {
      const body = await readJsonBody<{ text?: string }>(req);
      const settings = store.getSettings();
      const result = redactText(body.text || '', settings.redaction ?? DEFAULT_REDACTION_CONFIG);
      sendJson(res, 200, result);
      return true;
    }

    // Demo Seeding
    if (pathname === '/api/seed' && method === 'POST') {
      const demo = createDemoSeedData();
      store.seedDemoData(demo);
      bus.emit('seed', { traces: demo.traces.length });
      sendJson(res, 200, {
        ok: true,
        tracesSeeded: demo.traces.length,
        cassettesSeeded: demo.cassettes.length,
        suitesSeeded: demo.suites.length,
        alertsSeeded: demo.alerts.length,
        promptsSeeded: demo.prompts.length,
      });
      return true;
    }

    // Guardrail Alerts & Webhook Test
    if (pathname === '/api/alerts' && method === 'GET') {
      const unackOnly = urlObj.searchParams.get('unacknowledgedOnly') === 'true';
      const alerts = store.listAlerts(unackOnly, 100);
      sendJson(res, 200, {
        alerts,
        unreadCount: alerts.filter((a) => !a.acknowledged).length,
      });
      return true;
    }
    if (pathname === '/api/alerts/ack-all' && method === 'POST') {
      store.acknowledgeAllAlerts();
      sendJson(res, 200, { ok: true });
      return true;
    }
    if (pathname === '/api/alerts' && method === 'DELETE') {
      store.clearAlerts();
      sendJson(res, 200, { ok: true });
      return true;
    }
    const alertAckMatch = pathname.match(/^\/api\/alerts\/([^/]+)\/ack$/);
    if (alertAckMatch && method === 'POST') {
      const ok = store.acknowledgeAlert(decodeURIComponent(alertAckMatch[1]!));
      sendJson(res, ok ? 200 : 404, ok ? { ok: true } : { error: 'Alert not found' });
      return true;
    }
    if (pathname === '/api/guardrails/test-webhook' && method === 'POST') {
      const body = await readJsonBody<{ webhookUrl?: string }>(req, maxBodyBytes);
      const settings = store.getSettings();
      const url = (body.webhookUrl ?? settings.guardrails.webhookUrl ?? '').trim();
      const ssrfCheck = await validateProxyTargetUrlWithDns(
        url,
        settings.security.allowPrivateUpstreams,
      );
      if (!ssrfCheck.allowed) {
        sendJson(
          res,
          403,
          { ok: false, error: ssrfCheck.reason || 'Webhook URL blocked by SSRF guard.' },
          allowedCorsOrigin,
        );
        return true;
      }
      const result = await dispatchAlertWebhook(
        url,
        {
          id: `alt_test_${randomUUID().slice(0, 8)}`,
          severity: 'info',
          rule: 'SESSION_BUDGET',
          title: 'Glassbox Webhook Connectivity Test',
          message: 'Sample guardrail alert dispatched from Glassbox Studio.',
          sessionId: 'sess_test',
          traceId: null,
          metricValue: 0.5,
          threshold: 1.0,
          acknowledged: false,
          createdAt: new Date().toISOString(),
        },
        settings.security.allowPrivateUpstreams,
        req.socket.localPort,
      );
      sendJson(res, result.ok ? 200 : 400, result, allowedCorsOrigin);
      return true;
    }

    // Versioned Prompt Library
    if (pathname === '/api/prompts' && method === 'GET') {
      sendJson(res, 200, { prompts: store.listPrompts() });
      return true;
    }
    if (pathname === '/api/prompts' && method === 'POST') {
      const body = await readJsonBody<{
        name?: string;
        description?: string;
        tags?: string[];
        content?: string;
        model?: string;
        temperature?: number | null;
        commitMessage?: string;
      }>(req);
      if (!body.name || !body.content) {
        sendJson(res, 400, { error: 'name and content are required' });
        return true;
      }
      const created = store.createPrompt({
        name: body.name,
        description: body.description,
        tags: body.tags,
        content: body.content,
        model: body.model,
        temperature: body.temperature,
        commitMessage: body.commitMessage,
      });
      bus.emit('prompt', created);
      sendJson(res, 201, created);
      return true;
    }

    const promptDiffMatch = pathname.match(/^\/api\/prompts\/([^/]+)\/diff$/);
    if (promptDiffMatch && method === 'GET') {
      const prompt = store.getPrompt(decodeURIComponent(promptDiffMatch[1]!));
      if (!prompt) {
        sendJson(res, 404, { error: 'Prompt not found' });
        return true;
      }
      const fromV = Number(urlObj.searchParams.get('from') || 1);
      const toV = Number(urlObj.searchParams.get('to') || prompt.currentVersion);
      const left = prompt.versions.find((v) => v.version === fromV) ?? prompt.versions[0];
      const right =
        prompt.versions.find((v) => v.version === toV) ??
        prompt.versions[prompt.versions.length - 1];
      if (!left || !right) {
        sendJson(res, 404, { error: 'Prompt version not found' });
        return true;
      }
      const diff = computeLineDiff(left.content, right.content);
      sendJson(res, 200, {
        promptId: prompt.id,
        fromVersion: left.version,
        toVersion: right.version,
        ...diff,
      });
      return true;
    }

    const promptVerMatch = pathname.match(/^\/api\/prompts\/([^/]+)\/versions$/);
    if (promptVerMatch && method === 'POST') {
      const id = decodeURIComponent(promptVerMatch[1]!);
      const body = await readJsonBody<{
        content?: string;
        model?: string;
        temperature?: number | null;
        commitMessage?: string;
      }>(req);
      if (!body.content) {
        sendJson(res, 400, { error: 'content is required' });
        return true;
      }
      const updated = store.addPromptVersion(id, {
        content: body.content,
        model: body.model,
        temperature: body.temperature,
        commitMessage: body.commitMessage,
      });
      if (!updated) {
        sendJson(res, 404, { error: 'Prompt not found' });
        return true;
      }
      bus.emit('prompt', updated);
      sendJson(res, 200, updated);
      return true;
    }

    const promptItemMatch = pathname.match(/^\/api\/prompts\/([^/]+)$/);
    if (promptItemMatch) {
      const id = decodeURIComponent(promptItemMatch[1]!);
      if (method === 'GET') {
        const p = store.getPrompt(id);
        if (!p) {
          sendJson(res, 404, { error: 'Prompt not found' });
          return true;
        }
        sendJson(res, 200, p);
        return true;
      }
      if (method === 'DELETE') {
        const deleted = store.deletePrompt(id);
        sendJson(res, deleted ? 200 : 404, deleted ? { ok: true } : { error: 'Prompt not found' });
        return true;
      }
    }

    // Export
    if (pathname === '/api/export' && method === 'GET') {
      const format = (urlObj.searchParams.get('format') || 'jsonl').toLowerCase();
      const traces = store.getAllTraces(1000);
      if (format === 'otlp') {
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'content-disposition': 'attachment; filename="glassbox-traces-otlp.json"',
        });
        res.end(exportTracesToOtlp(traces));
        return true;
      }
      if (format === 'html') {
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'content-disposition': 'attachment; filename="glassbox-report.html"',
        });
        res.end(exportTracesToHtml(traces));
        return true;
      }
      if (format === 'har') {
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'content-disposition': 'attachment; filename="glassbox-traces.har"',
        });
        res.end(exportTracesToHar(traces));
        return true;
      }
      if (format === 'markdown' || format === 'md') {
        res.writeHead(200, {
          'content-type': 'text/markdown; charset=utf-8',
          'content-disposition': 'attachment; filename="glassbox-report.md"',
        });
        res.end(exportTracesToMarkdown(traces));
        return true;
      }
      res.writeHead(200, {
        'content-type': 'application/x-ndjson; charset=utf-8',
        'content-disposition': 'attachment; filename="glassbox-traces.jsonl"',
      });
      res.end(exportTracesToJsonl(traces));
      return true;
    }

    sendJson(res, 404, { error: `Unknown API route: ${method} ${pathname}` });
    return true;
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      sendJson(res, 413, { error: err.message }, allowedCorsOrigin);
      return true;
    }
    if (err instanceof InvalidJsonBodyError) {
      sendJson(res, 400, { error: err.message }, allowedCorsOrigin);
      return true;
    }
    sendJson(res, 500, { error: (err as Error).message }, allowedCorsOrigin);
    return true;
  }
}

async function executeEvalMatrix(
  suite: EvalSuite,
  targets: EvalMatrixTarget[],
  store: GlassboxStore,
  simulate: boolean,
): Promise<EvalMatrixResult> {
  const startedAt = new Date().toISOString();
  const existingTraces = store.getAllTraces(300);
  const traceById = new Map(existingTraces.map((t) => [t.id, t]));
  const cells: EvalMatrixCell[] = [];
  const targetStats: EvalMatrixResult['targets'] = [];

  for (const target of targets) {
    let passedCases = 0;
    let totalCostUsd = 0;
    let totalDurationMs = 0;

    for (const evalCase of suite.cases) {
      let baseTrace =
        (evalCase.traceId ? traceById.get(evalCase.traceId) : undefined) ??
        (evalCase.inputPrompt
          ? existingTraces.find((t) =>
              t.messages.some((m) =>
                m.content.toLowerCase().includes(evalCase.inputPrompt!.toLowerCase()),
              ),
            )
          : undefined) ??
        existingTraces[0];

      if (!baseTrace) {
        // Synthesize minimal base trace so suites can run even on empty DB
        const settings = store.getSettings();
        baseTrace = finalizeTrace({
          traceId: `tr_base_${randomUUID().slice(0, 8)}`,
          sessionId: 'sess_eval_matrix',
          parentTraceId: null,
          agentName: 'eval-arena',
          provider: inferProviderForModel(target.model, 'openai'),
          model: target.model,
          endpoint: '/v1/chat/completions',
          method: 'POST',
          status: 'ok',
          httpStatus: 200,
          streamed: false,
          cacheHit: false,
          chaosInjected: false,
          startedAt: new Date().toISOString(),
          durationMs: 320,
          ttftMs: null,
          parsedReq: {
            model: target.model,
            systemPrompt: target.systemPromptOverride ?? evalCase.systemPrompt ?? '',
            messages: [
              { role: 'user', content: evalCase.inputPrompt || evalCase.name },
            ],
            tools: [],
            temperature: target.temperature ?? 0.2,
            stream: false,
          },
          parsedRes: {
            model: target.model,
            outputText: `Evaluated response for "${evalCase.name}"`,
            outputThinking: '',
            outputToolCalls: [],
            inputTokens: 48,
            outputTokens: 36,
            cachedTokens: 0,
            errorMessage: null,
          },
          tags: ['eval-matrix'],
          headers: {},
          requestBody: {},
          responseBody: {},
          settings,
        });
      }

      const evaluatedTrace = await executeTimeTravelReplay(
        baseTrace,
        {
          sourceTraceId: baseTrace.id,
          model: target.model,
          temperature: target.temperature !== undefined ? target.temperature : baseTrace.temperature,
          systemPrompt:
            target.systemPromptOverride !== undefined
              ? target.systemPromptOverride
              : evalCase.systemPrompt ?? baseTrace.systemPrompt,
          simulate,
        },
        store,
      );

      const assertions = evalCase.assertions.map((a) => evaluateAssertion(a, evaluatedTrace));
      const passedCount = assertions.filter((a) => a.passed).length;
      const passed = assertions.every((a) => a.passed);
      const scorePct =
        assertions.length > 0 ? Math.round((passedCount / assertions.length) * 100) : 100;

      if (passed) passedCases++;
      totalCostUsd += evaluatedTrace.costUsd;
      totalDurationMs += evaluatedTrace.durationMs;

      cells.push({
        targetLabel: target.label || target.model,
        model: target.model,
        caseId: evalCase.id,
        caseName: evalCase.name,
        passed,
        scorePct,
        durationMs: evaluatedTrace.durationMs,
        costUsd: evaluatedTrace.costUsd,
        outputPreview: evaluatedTrace.outputText.slice(0, 180),
        assertions,
      });
    }

    const totalCases = suite.cases.length;
    targetStats.push({
      label: target.label || target.model,
      model: target.model,
      passedCases,
      totalCases,
      passRatePct: totalCases > 0 ? Math.round((passedCases / totalCases) * 1000) / 10 : 100,
      totalCostUsd: Math.round(totalCostUsd * 1_000_000) / 1_000_000,
      avgDurationMs: totalCases > 0 ? Math.round(totalDurationMs / totalCases) : 0,
    });
  }

  return {
    id: `mtx_${randomUUID().slice(0, 10)}`,
    suiteId: suite.id,
    suiteName: suite.name,
    startedAt,
    completedAt: new Date().toISOString(),
    targets: targetStats,
    cells,
  };
}

function buildReplayDiffResult(
  baseTrace: TraceRecord,
  replayedTrace: TraceRecord,
): ReplayDiffResult {
  const diff = computeLineDiff(baseTrace.outputText, replayedTrace.outputText);
  return {
    baseTrace,
    replayedTrace,
    lines: diff.lines,
    stats: {
      addedLines: diff.addedLines,
      removedLines: diff.removedLines,
      unchangedLines: diff.unchangedLines,
      similarityPct: diff.similarityPct,
      costDeltaUsd:
        Math.round((replayedTrace.costUsd - baseTrace.costUsd) * 1_000_000) / 1_000_000,
      tokenDelta: replayedTrace.totalTokens - baseTrace.totalTokens,
      latencyDeltaMs: replayedTrace.durationMs - baseTrace.durationMs,
    },
  };
}

async function executeTimeTravelReplay(
  baseTrace: TraceRecord,
  req: ReplayRequest,
  store: GlassboxStore,
): Promise<TraceRecord> {
  const settings = store.getSettings();
  const model = req.model || baseTrace.model;
  const temperature =
    req.temperature !== undefined ? req.temperature : baseTrace.temperature;
  const systemPrompt =
    req.systemPrompt !== undefined ? req.systemPrompt : baseTrace.systemPrompt;
  const messages: NormalizedMessage[] = req.messages ?? baseTrace.messages;

  const provider = inferProviderForModel(model, baseTrace.provider);
  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();
  const traceId = `tr_rep_${randomUUID().slice(0, 10)}`;

  const hasLiveKey = hasUpstreamCredentials(provider);
  const shouldSimulate = req.simulate === true || !hasLiveKey;

  if (!shouldSimulate) {
    try {
      const liveRes = await callLiveProviderForReplay({
        provider,
        model,
        temperature,
        systemPrompt,
        messages,
        settings,
      });

      const durationMs = Math.max(1, Date.now() - startedMs);
      const parsedRes = parseProviderResponse(provider, liveRes.body, false);
      return finalizeTrace({
        traceId,
        sessionId: baseTrace.sessionId,
        parentTraceId: baseTrace.id,
        agentName: baseTrace.agentName,
        provider,
        model: parsedRes.model ?? model,
        endpoint: liveRes.endpoint,
        method: 'POST',
        status: liveRes.status >= 400 ? 'error' : 'ok',
        httpStatus: liveRes.status,
        streamed: false,
        cacheHit: false,
        chaosInjected: false,
        startedAt,
        durationMs,
        ttftMs: null,
        parsedReq: {
          model,
          systemPrompt,
          messages,
          tools: baseTrace.tools,
          temperature,
          stream: false,
        },
        parsedRes,
        tags: Array.from(new Set([...baseTrace.tags, 'time-travel-replay'])),
        headers: { 'content-type': 'application/json' },
        requestBody: liveRes.requestBody,
        responseBody: liveRes.body,
        settings,
      });
    } catch {
      // Fall back to deterministic simulator if upstream unreachable
    }
  }

  // Deterministic Local Time-Travel Simulator (works 100% offline with zero API keys)
  const simulatedOutput = buildSimulatedReplayOutput(
    baseTrace,
    model,
    temperature,
    systemPrompt,
    messages,
  );
  const inputTokens =
    estimateTokens(systemPrompt) +
    messages.reduce((acc, m) => acc + estimateTokens(m.content) + 4, 0);
  const outputTokens = estimateTokens(simulatedOutput);
  const durationMs = Math.max(
    45,
    Math.round((baseTrace.durationMs || 420) * (model.includes('mini') || model.includes('flash') || model.includes('haiku') ? 0.55 : 0.85)),
  );

  return finalizeTrace({
    traceId,
    sessionId: baseTrace.sessionId,
    parentTraceId: baseTrace.id,
    agentName: baseTrace.agentName,
    provider,
    model,
    endpoint: baseTrace.endpoint,
    method: 'POST',
    status: 'ok',
    httpStatus: 200,
    streamed: false,
    cacheHit: false,
    chaosInjected: false,
    startedAt,
    durationMs,
    ttftMs: null,
    parsedReq: {
      model,
      systemPrompt,
      messages,
      tools: baseTrace.tools,
      temperature,
      stream: false,
    },
    parsedRes: {
      model,
      outputText: simulatedOutput,
      outputThinking: baseTrace.outputThinking
        ? `[Replayed under ${model} @ temp=${temperature ?? 'default'}] ${baseTrace.outputThinking}`
        : '',
      outputToolCalls: baseTrace.outputToolCalls,
      inputTokens,
      outputTokens,
      cachedTokens: 0,
      errorMessage: null,
    },
    tags: Array.from(new Set([...baseTrace.tags, 'time-travel-replay', 'simulated'])),
    headers: { 'content-type': 'application/json', 'x-glassbox-replay': 'simulated' },
    requestBody: { model, temperature, systemPrompt, messages },
    responseBody: {
      simulated: true,
      model,
      output: simulatedOutput,
    },
    settings,
  });
}

function inferProviderForModel(model: string, fallback: Provider): Provider {
  const m = model.toLowerCase();
  if (m.startsWith('claude')) return 'anthropic';
  if (m.startsWith('gemini')) return 'gemini';
  if (m.startsWith('gpt-') || /^o[134](-|$)/.test(m)) return 'openai';
  if (m.includes(':') || /^(llama|qwen|mistral|phi)/.test(m)) return 'ollama';
  return fallback;
}

function hasUpstreamCredentials(provider: Provider): boolean {
  if (provider === 'openai') return Boolean(process.env.OPENAI_API_KEY);
  if (provider === 'anthropic') return Boolean(process.env.ANTHROPIC_API_KEY);
  if (provider === 'gemini') return Boolean(process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY);
  if (provider === 'ollama') return Boolean(process.env.OLLAMA_HOST || process.env.OLLAMA_BASE_URL);
  return false;
}

async function callLiveProviderForReplay(params: {
  provider: Provider;
  model: string;
  temperature: number | null;
  systemPrompt: string;
  messages: NormalizedMessage[];
  settings: GlassboxSettings;
}): Promise<{ status: number; body: unknown; endpoint: string; requestBody: unknown }> {
  const parseResponseBody = async (res: Response): Promise<unknown> => {
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      return { raw: text };
    }
  };

  if (params.provider === 'anthropic') {
    const endpoint = '/v1/messages';
    const requestBody = {
      model: params.model,
      max_tokens: 1024,
      ...(params.temperature !== null ? { temperature: params.temperature } : {}),
      ...(params.systemPrompt ? { system: params.systemPrompt } : {}),
      messages: params.messages
        .filter((m) => m.role === 'user' || m.role === 'assistant')
        .map((m) => ({ role: m.role, content: m.content })),
    };
    const res = await fetch(`${params.settings.upstreams.anthropic.replace(/\/+$/, '')}${endpoint}`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'content-type': 'application/json',
        'x-api-key': process.env.ANTHROPIC_API_KEY || '',
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(requestBody),
    });
    const body = await parseResponseBody(res);
    return { status: res.status, body, endpoint, requestBody };
  }

  if (params.provider === 'gemini') {
    const endpoint = `/v1beta/models/${encodeURIComponent(params.model)}:generateContent`;
    const requestBody: Record<string, unknown> = {
      ...(params.systemPrompt
        ? { systemInstruction: { parts: [{ text: params.systemPrompt }] } }
        : {}),
      contents: params.messages.map((m) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: m.content }],
      })),
      ...(params.temperature !== null
        ? { generationConfig: { temperature: params.temperature } }
        : {}),
    };
    const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '';
    const res = await fetch(`${params.settings.upstreams.gemini.replace(/\/+$/, '')}${endpoint}`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'content-type': 'application/json',
        ...(apiKey ? { 'x-goog-api-key': apiKey } : {}),
      },
      body: JSON.stringify(requestBody),
    });
    const body = await parseResponseBody(res);
    return { status: res.status, body, endpoint, requestBody };
  }

  const endpoint = '/v1/chat/completions';
  const openAiMsgs = [
    ...(params.systemPrompt ? [{ role: 'system', content: params.systemPrompt }] : []),
    ...params.messages.map((m) => ({ role: m.role, content: m.content })),
  ];
  const requestBody = {
    model: params.model,
    ...(params.temperature !== null ? { temperature: params.temperature } : {}),
    messages: openAiMsgs,
  };
  const baseUrl =
    params.provider === 'ollama'
      ? params.settings.upstreams.ollama
      : params.settings.upstreams.openai;

  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (params.provider === 'openai' && process.env.OPENAI_API_KEY) {
    headers.authorization = `Bearer ${process.env.OPENAI_API_KEY}`;
  }

  const res = await fetch(`${baseUrl.replace(/\/+$/, '')}${endpoint}`, {
    method: 'POST',
    redirect: 'manual',
    headers,
    body: JSON.stringify(requestBody),
  });
  const body = await parseResponseBody(res);
  return { status: res.status, body, endpoint, requestBody };
}

function buildSimulatedReplayOutput(
  baseTrace: TraceRecord,
  newModel: string,
  newTemp: number | null,
  newSystem: string,
  newMessages: NormalizedMessage[],
): string {
  const baseOut = baseTrace.outputText || '(No text output in base trace; tool-call turn)';
  const notes: string[] = [];

  if (newModel !== baseTrace.model) {
    notes.push(`Model switched from ${baseTrace.model} -> ${newModel}`);
  }
  if (newTemp !== baseTrace.temperature) {
    notes.push(`Temperature adjusted (${baseTrace.temperature ?? 'auto'} -> ${newTemp ?? 'auto'})`);
  }
  if (newSystem.trim() !== baseTrace.systemPrompt.trim()) {
    notes.push('System prompt modified');
  }
  const lastUserNew = newMessages.findLast((m) => m.role === 'user')?.content ?? '';
  const lastUserOld = baseTrace.messages.findLast((m) => m.role === 'user')?.content ?? '';
  if (lastUserNew !== lastUserOld) {
    notes.push('User prompt updated');
  }

  const wantsJson =
    /json/i.test(newSystem) || /json/i.test(lastUserNew);

  if (wantsJson) {
    try {
      const parsed = JSON.parse(baseOut);
      return JSON.stringify(
        {
          ...parsed,
          replayed_with: newModel,
          replay_notes: notes.length > 0 ? notes : ['Deterministic replay verified'],
        },
        null,
        2,
      );
    } catch {
      // fall through to prose diff
    }
  }

  if (notes.length === 0) {
    return baseOut;
  }

  const header = `[Glassbox Replay Sandbox | ${notes.join(' | ')}]`;
  if (/concise|bullet|short/i.test(newSystem) && baseOut.includes('\n')) {
    const compact = baseOut
      .split('\n')
      .filter((line) => line.trim())
      .slice(0, 3)
      .join('\n');
    return `${compact}\n\n${header}`;
  }

  return `${baseOut}\n\n${header}`;
}
