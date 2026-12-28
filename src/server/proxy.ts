import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import zlib from 'node:zlib';
import {
  analyzePromptCacheBreak,
  buildCacheBreakWarning,
  lintAnthropicCacheControl,
} from '../core/cache-analyzer.js';
import { evaluateChaos } from '../core/chaos.js';
import {
  dispatchAlertWebhook,
  evaluatePostTraceGuardrails,
  evaluatePreRequestGuardrail,
} from '../core/guardrails.js';
import {
  detectProvider,
  parseProviderRequest,
  parseProviderResponse,
} from '../core/parsers/index.js';
import { calculateCost } from '../core/pricing.js';
import { computeCassetteKey } from '../core/recorder.js';
import { redactJson } from '../core/redactor.js';
import {
  inferProviderFromModelName,
  isRetryableHttpStatus,
  isSameProtocolProvider,
  resolveModelRoute,
  rewriteGeminiEndpointModel,
  rewriteRequestBodyModel,
} from '../core/routing.js';
import {
  collectConfiguredUpstreamHosts,
  validateProxyTargetUrlWithDns,
} from '../core/security.js';
import { analyzeContext, estimateTokens } from '../core/tokenizer.js';
import type {
  CassetteRecord,
  GlassboxSettings,
  GuardrailAlert,
  Provider,
  TraceRecord,
  TraceStatus,
} from '../core/types.js';
import type { GlassboxStore } from '../db/store.js';
import { BreakpointQueueFullError, type BreakpointManager } from './breakpoints.js';
import type { TraceEventBus } from './events.js';

let retentionInsertCounter = 0;

export interface ProxyRequestOptions {
  defaultSessionId?: string;
  defaultAgentName?: string;
}

export class PayloadTooLargeError extends Error {
  public readonly statusCode = 413;
  constructor(maxBytes: number) {
    super(
      `Request payload exceeded maximum allowed size of ${Math.round((maxBytes / (1024 * 1024)) * 10) / 10} MB.`,
    );
    this.name = 'PayloadTooLargeError';
  }
}

export function isProxyPath(pathname: string): boolean {
  const lower = pathname.toLowerCase();
  return (
    pathname.startsWith('/v1/chat/completions') ||
    pathname.startsWith('/v1/responses') ||
    pathname.startsWith('/v1/embeddings') ||
    pathname.startsWith('/v1/messages') ||
    pathname.startsWith('/v1beta/') ||
    pathname.startsWith('/openai/deployments/') ||
    /^\/model\/[^/].*\/converse(?:-stream)?$/i.test(lower) ||
    pathname.startsWith('/mcp') ||
    pathname.startsWith('/proxy/')
  );
}

export function readRawBody(
  req: IncomingMessage,
  maxBytes = 10 * 1024 * 1024,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const cleanup = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('close', onClose);
    };

    const onData = (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      totalBytes += buf.length;
      if (maxBytes > 0 && totalBytes > maxBytes) {
        settled = true;
        cleanup();
        req.pause();
        reject(new PayloadTooLargeError(maxBytes));
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (!settled) {
        settled = true;
        cleanup();
        resolve(Buffer.concat(chunks));
      }
    };

    const onError = (err: Error) => {
      if (!settled) {
        settled = true;
        cleanup();
        reject(err);
      }
    };

    const onClose = () => {
      if (!settled && !req.complete) {
        settled = true;
        cleanup();
        reject(new Error('Client disconnected before request body completed.'));
      }
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('close', onClose);
  });
}

function decompressRequestBody(
  buf: Buffer,
  contentEncoding: string | undefined,
  maxBytes: number,
): Buffer {
  if (!contentEncoding || buf.length === 0) return buf;
  const enc = contentEncoding.toLowerCase().trim();
  const limit = maxBytes > 0 ? maxBytes : 10 * 1024 * 1024;
  try {
    if (enc === 'gzip' || enc === 'x-gzip') {
      return zlib.gunzipSync(buf, { maxOutputLength: limit });
    }
    if (enc === 'deflate') {
      return zlib.inflateSync(buf, { maxOutputLength: limit });
    }
    if (enc === 'br') {
      return zlib.brotliDecompressSync(buf, { maxOutputLength: limit });
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ERR_BUFFER_TOO_LARGE' || err instanceof RangeError) {
      throw new PayloadTooLargeError(limit);
    }
    // Malformed compressed payload: let upstream report the decoding error
  }
  return buf;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeHeaders(raw: IncomingMessage['headers']): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined) continue;
    out[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v);
  }
  return out;
}

function resolveUpstreamTarget(
  pathname: string,
  search: string,
  headers: Record<string, string>,
  provider: Provider,
  settings: GlassboxSettings,
): { targetUrl: string; cleanEndpoint: string } {
  // Custom explicit proxy path: /proxy/https://host/v1/... or /proxy/host/v1/...
  if (pathname.startsWith('/proxy/')) {
    const remainder = pathname.slice('/proxy/'.length);
    let urlStr = remainder;
    if (!/^https?:\/\//i.test(urlStr)) {
      urlStr = `https://${urlStr}`;
    }
    return {
      targetUrl: `${urlStr}${search}`,
      cleanEndpoint: pathname,
    };
  }

  const explicitUpstream = headers['x-glassbox-upstream'];
  let baseUrl = settings.upstreams.openai;
  if (explicitUpstream) {
    baseUrl = explicitUpstream;
  } else if (provider === 'anthropic') {
    baseUrl = settings.upstreams.anthropic;
  } else if (provider === 'gemini') {
    baseUrl = settings.upstreams.gemini;
  } else if (provider === 'ollama') {
    baseUrl = settings.upstreams.ollama;
  } else if (provider === 'mcp') {
    baseUrl = settings.upstreams.mcp || 'http://127.0.0.1:3000';
  } else if (provider === 'azure') {
    baseUrl = settings.upstreams.azure || process.env.AZURE_OPENAI_ENDPOINT || '';
  } else if (provider === 'bedrock') {
    baseUrl =
      settings.upstreams.bedrock ||
      process.env.AWS_BEDROCK_ENDPOINT ||
      `https://bedrock-runtime.${process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || 'us-east-1'}.amazonaws.com`;
  }

  const cleanBase = baseUrl.replace(/\/+$/, '');
  return {
    targetUrl: `${cleanBase}${pathname}${search}`,
    cleanEndpoint: pathname,
  };
}

function buildForwardHeaders(
  incoming: Record<string, string>,
  targetUrl: string,
  stripContentEncoding = false,
): Record<string, string> {
  const hopByHop = new Set([
    'host',
    'connection',
    'content-length',
    'transfer-encoding',
    'keep-alive',
    'accept-encoding',
    'te',
    'trailer',
    'upgrade',
    'proxy-connection',
    'proxy-authenticate',
    'proxy-authorization',
    'x-glassbox-session',
    'x-glassbox-agent',
    'x-glassbox-parent-id',
    'x-glassbox-tags',
    'x-glassbox-upstream',
    'x-glassbox-token',
  ]);

  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(incoming)) {
    const lower = k.toLowerCase();
    if (hopByHop.has(lower)) continue;
    if (stripContentEncoding && lower === 'content-encoding') continue;
    out[k] = v;
  }

  try {
    out.host = new URL(targetUrl).host;
  } catch {
    // ignore
  }
  return out;
}

function extractSseIncrementalText(completeLines: string[]): string {
  let out = '';
  for (const line of completeLines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) continue;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    try {
      const obj = JSON.parse(payload) as Record<string, unknown>;
      // OpenAI chat completions delta
      const choices = obj.choices as Array<{ delta?: { content?: string } }> | undefined;
      if (choices?.[0]?.delta?.content) {
        out += choices[0].delta.content;
        continue;
      }
      // OpenAI Responses API output_text delta
      if (obj.type === 'response.output_text.delta' && typeof obj.delta === 'string') {
        out += obj.delta;
        continue;
      }
      // Anthropic content_block_delta
      if (obj.delta && typeof obj.delta === 'object') {
        const delta = obj.delta as { text?: string };
        if (typeof delta.text === 'string' && delta.text) {
          out += delta.text;
          continue;
        }
      }
      // Gemini candidates (exclude internal thought parts from live outputText)
      const candidates = obj.candidates as
        | Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>
        | undefined;
      const gText = candidates?.[0]?.content?.parts
        ?.filter((p) => p.thought !== true && typeof p.text === 'string')
        .map((p) => p.text || '')
        .join('');
      if (gText) {
        out += gText;
      }
    } catch {
      // ignore non-JSON SSE data lines
    }
  }
  return out;
}

function parseRetryAfterMs(headerVal: string | null): number | null {
  if (!headerVal) return null;
  const secs = Number(headerVal.trim());
  if (Number.isFinite(secs) && secs >= 0) {
    return Math.min(10_000, Math.round(secs * 1000));
  }
  const dateMs = Date.parse(headerVal);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, Math.min(10_000, dateMs - Date.now()));
  }
  return null;
}

function isTextContentType(contentType: string): boolean {
  const lower = contentType.toLowerCase();
  return (
    lower.includes('json') ||
    lower.startsWith('text/') ||
    lower.includes('xml') ||
    lower.includes('javascript') ||
    lower.includes('x-ndjson') ||
    lower.includes('event-stream')
  );
}

export async function handleProxyRequest(
  req: IncomingMessage,
  res: ServerResponse,
  urlObj: URL,
  store: GlassboxStore,
  bus: TraceEventBus,
  breakpoints?: BreakpointManager,
  options?: ProxyRequestOptions,
): Promise<void> {
  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();
  const method = (req.method || 'POST').toUpperCase();
  const headers = normalizeHeaders(req.headers);
  const settings = store.getSettings();

  let rawBodyBuf: Buffer;
  let decodedBodyBuf: Buffer;
  try {
    rawBodyBuf = await readRawBody(req, settings.security.maxBodyBytes);
    decodedBodyBuf = decompressRequestBody(
      rawBodyBuf,
      headers['content-encoding'],
      settings.security.maxBodyBytes,
    );
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      res.writeHead(413, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: err.message, type: 'payload_too_large' },
        }),
      );
      return;
    }
    throw err;
  }

  const rawBodyText = decodedBodyBuf.toString('utf8');
  let parsedBody: unknown = {};
  if (rawBodyText.trim()) {
    try {
      parsedBody = JSON.parse(rawBodyText);
    } catch {
      parsedBody = { raw: rawBodyText };
    }
  }

  const modelHint =
    parsedBody &&
    typeof parsedBody === 'object' &&
    typeof (parsedBody as Record<string, unknown>).model === 'string'
      ? String((parsedBody as Record<string, unknown>).model)
      : undefined;

  const provider = detectProvider(
    urlObj.pathname,
    headers,
    modelHint,
    headers['x-glassbox-upstream'],
    parsedBody,
  );

  let activePathname = urlObj.pathname;
  let parsedReq = parseProviderRequest(provider, parsedBody, activePathname);
  const sessionId =
    headers['x-glassbox-session'] ||
    options?.defaultSessionId ||
    `sess_${randomUUID().slice(0, 10)}`;
  const agentName =
    headers['x-glassbox-agent'] || options?.defaultAgentName || 'default-agent';
  const parentTraceId = headers['x-glassbox-parent-id'] || null;
  const tags = headers['x-glassbox-tags']
    ? headers['x-glassbox-tags']
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : [];

  const traceId = `tr_${randomUUID().slice(0, 12)}`;
  const isExplicitTarget =
    urlObj.pathname.startsWith('/proxy/') || Boolean(headers['x-glassbox-upstream']);

  const { targetUrl: initialTargetUrl, cleanEndpoint } = resolveUpstreamTarget(
    activePathname,
    urlObj.search,
    headers,
    provider,
    settings,
  );

  // 0a. SSRF Protection Guard (with DNS resolution check; configured upstream origins
  // are ONLY trusted on native provider routes — never on `/proxy/*` or `x-glassbox-upstream`)
  const trustedOrigins = isExplicitTarget
    ? undefined
    : collectConfiguredUpstreamHosts(
        settings.upstreams as unknown as Record<string, string | undefined>,
      );

  const ssrfCheck = await validateProxyTargetUrlWithDns(
    initialTargetUrl,
    settings.security.allowPrivateUpstreams,
    trustedOrigins,
  );
  if (!ssrfCheck.allowed) {
    const durationMs = Math.max(1, Date.now() - startedMs);
    const errMsg = ssrfCheck.reason || 'Blocked by Glassbox SSRF Guard.';
    const errorBody = {
      error: { message: errMsg, type: 'ssrf_blocked' },
    };
    const trace = finalizeTrace({
      traceId,
      sessionId,
      parentTraceId,
      agentName,
      provider,
      model: parsedReq.model,
      endpoint: cleanEndpoint,
      method,
      status: 'error',
      httpStatus: 403,
      streamed: false,
      cacheHit: false,
      chaosInjected: false,
      startedAt,
      durationMs,
      ttftMs: null,
      parsedReq,
      parsedRes: {
        outputText: '',
        outputThinking: '',
        outputToolCalls: [],
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        errorMessage: errMsg,
      },
      tags: [...tags, 'ssrf-blocked'],
      headers,
      requestBody: parsedBody,
      responseBody: errorBody,
      settings,
    });
    persistTraceAndGuardrails(store, bus, trace, settings, req.socket.localPort);
    res.writeHead(403, {
      'content-type': 'application/json',
      'x-glassbox-trace-id': trace.id,
      'x-glassbox-security': 'ssrf-blocked',
    });
    res.end(JSON.stringify(errorBody));
    return;
  }

  // 0b. Check Pre-Request Budget Circuit Breaker
  const preSessionCost = store.getSessionCostUsd(sessionId);
  const preDailyCost = store.getDailyCostUsd();
  const guardDecision = evaluatePreRequestGuardrail(
    settings.guardrails,
    preSessionCost,
    preDailyCost,
  );
  if (guardDecision.blocked) {
    const durationMs = Math.max(1, Date.now() - startedMs);
    const errMessage =
      guardDecision.reason || 'Glassbox Circuit Breaker: Budget threshold exceeded.';
    const errorBody = {
      error: {
        message: errMessage,
        type: 'budget_exceeded',
        code: guardDecision.rule ?? 'SESSION_BUDGET',
      },
    };
    const trace = finalizeTrace({
      traceId,
      sessionId,
      parentTraceId,
      agentName,
      provider,
      model: parsedReq.model,
      endpoint: cleanEndpoint,
      method,
      status: 'error',
      httpStatus: 402,
      streamed: false,
      cacheHit: false,
      chaosInjected: false,
      startedAt,
      durationMs,
      ttftMs: null,
      parsedReq,
      parsedRes: {
        outputText: '',
        outputThinking: '',
        outputToolCalls: [],
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        errorMessage: errMessage,
      },
      tags: [...tags, 'guardrail-blocked'],
      headers,
      requestBody: parsedBody,
      responseBody: errorBody,
      settings,
    });
    store.insertTrace(trace);
    bus.emit('trace', store.toTraceSummary(trace));

    const blockAlert: GuardrailAlert = {
      id: `alt_${randomUUID().slice(0, 12)}`,
      severity: 'critical',
      rule: guardDecision.rule ?? 'SESSION_BUDGET',
      title: `Circuit breaker blocked request (${guardDecision.rule})`,
      message: errMessage,
      sessionId,
      traceId,
      metricValue: guardDecision.metricValue ?? 0,
      threshold: guardDecision.threshold ?? 0,
      acknowledged: false,
      createdAt: new Date().toISOString(),
    };
    store.insertAlert(blockAlert);
    bus.emit('alert', blockAlert);
    if (settings.guardrails.webhookUrl) {
      void dispatchAlertWebhook(
        settings.guardrails.webhookUrl,
        blockAlert,
        settings.security.allowPrivateUpstreams,
        req.socket.localPort,
      );
    }

    res.writeHead(402, {
      'content-type': 'application/json',
      'x-glassbox-trace-id': trace.id,
      'x-glassbox-guardrail': 'blocked',
    });
    res.end(JSON.stringify(errorBody));
    return;
  }

  let bodyRewritten = false;

  // 0c. Interactive In-Flight Breakpoints (Request Phase)
  if (breakpoints) {
    const matchedRule = breakpoints.matchRule(settings.breakpoints, {
      provider,
      model: parsedReq.model,
      agentName,
      tools: parsedReq.tools,
      phase: 'request',
    });
    if (matchedRule) {
      let pauseHandle: ReturnType<BreakpointManager['pauseRequest']>;
      try {
        pauseHandle = breakpoints.pauseRequest({
          traceId,
          rule: matchedRule,
          sessionId,
          agentName,
          provider,
          model: parsedReq.model,
          endpoint: cleanEndpoint,
          method,
          headers,
          requestBody: parsedBody,
          timeoutSec: settings.breakpoints.timeoutSec,
        });
      } catch (err) {
        if (err instanceof BreakpointQueueFullError) {
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              error: { message: err.message, type: 'breakpoint_queue_full' },
            }),
          );
          return;
        }
        throw err;
      }

      const { pending, wait } = pauseHandle;
      const onClientDrop = () => {
        if (!res.writableEnded) {
          breakpoints.abortIfPending(pending.id);
        }
      };
      res.once('close', onClientDrop);

      bus.emit('breakpoint_paused', pending);
      const resolution = await wait;
      res.off('close', onClientDrop);
      bus.emit('breakpoint_resolved', { id: pending.id, action: resolution.action });

      if (resolution.action === 'abort') {
        const statusCode = resolution.abortStatusCode ?? 499;
        const msg = resolution.abortMessage || 'Aborted by developer at Glassbox Breakpoint.';
        const errBody = { error: { message: msg, type: 'breakpoint_aborted' } };
        const trace = finalizeTrace({
          traceId,
          sessionId,
          parentTraceId,
          agentName,
          provider,
          model: parsedReq.model,
          endpoint: cleanEndpoint,
          method,
          status: 'error',
          httpStatus: statusCode,
          streamed: false,
          cacheHit: false,
          chaosInjected: false,
          startedAt,
          durationMs: Math.max(1, Date.now() - startedMs),
          ttftMs: null,
          parsedReq,
          parsedRes: {
            outputText: '',
            outputThinking: '',
            outputToolCalls: [],
            inputTokens: 0,
            outputTokens: 0,
            cachedTokens: 0,
            errorMessage: msg,
          },
          tags: [...tags, 'breakpoint-aborted'],
          headers,
          requestBody: parsedBody,
          responseBody: errBody,
          settings,
        });
        persistTraceAndGuardrails(store, bus, trace, settings, req.socket.localPort);
        if (!res.writableEnded && !res.destroyed) {
          res.writeHead(statusCode, {
            'content-type': 'application/json',
            'x-glassbox-trace-id': trace.id,
            'x-glassbox-breakpoint': 'aborted',
          });
          res.end(JSON.stringify(errBody));
        }
        return;
      }

      if (resolution.action === 'mock') {
        const mockStatus = resolution.mockStatusCode ?? 200;
        const mockBody =
          resolution.mockBody !== undefined
            ? resolution.mockBody
            : {
                id: `mock_${traceId}`,
                object: 'chat.completion',
                model: parsedReq.model,
                choices: [
                  {
                    index: 0,
                    message: {
                      role: 'assistant',
                      content: '[Mocked at Glassbox Breakpoint]',
                    },
                    finish_reason: 'stop',
                  },
                ],
                usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 },
              };
        const parsedRes = parseProviderResponse(provider, mockBody, false);
        const trace = finalizeTrace({
          traceId,
          sessionId,
          parentTraceId,
          agentName,
          provider,
          model: parsedRes.model ?? parsedReq.model,
          endpoint: cleanEndpoint,
          method,
          status: mockStatus >= 400 ? 'error' : 'ok',
          httpStatus: mockStatus,
          streamed: false,
          cacheHit: false,
          chaosInjected: false,
          startedAt,
          durationMs: Math.max(1, Date.now() - startedMs),
          ttftMs: null,
          parsedReq,
          parsedRes,
          tags: [...tags, 'breakpoint-mocked'],
          headers,
          requestBody: parsedBody,
          responseBody: mockBody,
          settings,
        });
        persistTraceAndGuardrails(store, bus, trace, settings, req.socket.localPort);
        if (!res.writableEnded && !res.destroyed) {
          res.writeHead(mockStatus, {
            'content-type': 'application/json',
            'x-glassbox-trace-id': trace.id,
            'x-glassbox-breakpoint': 'mocked',
          });
          res.end(JSON.stringify(mockBody));
        }
        return;
      }

      // action === 'resume' (optionally with mutated request body)
      if (resolution.modifiedBody !== undefined) {
        parsedBody = resolution.modifiedBody;
        rawBodyBuf = Buffer.from(JSON.stringify(parsedBody), 'utf8');
        bodyRewritten = true;
        parsedReq = parseProviderRequest(provider, parsedBody, activePathname);
        tags.push('breakpoint-edited');
      } else {
        tags.push('breakpoint-resumed');
      }
    }
  }

  // 1. Check Chaos Injection when in chaos mode
  const chaosActive = settings.proxyMode === 'chaos' || settings.chaos.enabled;
  if (chaosActive) {
    const chaosConfig =
      settings.proxyMode === 'chaos'
        ? { ...settings.chaos, enabled: true }
        : settings.chaos;
    const decision = evaluateChaos(chaosConfig, provider);
    if (decision.delayMs > 0) {
      await sleep(decision.delayMs);
    }
    if (decision.injectError) {
      const durationMs = Date.now() - startedMs;
      const trace = finalizeTrace({
        traceId,
        sessionId,
        parentTraceId,
        agentName,
        provider,
        model: parsedReq.model,
        endpoint: cleanEndpoint,
        method,
        status: 'chaos_injected',
        httpStatus: decision.statusCode,
        streamed: false,
        cacheHit: false,
        chaosInjected: true,
        startedAt,
        durationMs,
        ttftMs: null,
        parsedReq,
        parsedRes: {
          outputText: '',
          outputThinking: '',
          outputToolCalls: [],
          inputTokens: 0,
          outputTokens: 0,
          cachedTokens: 0,
          errorMessage: decision.errorMessage,
        },
        tags: [...tags, 'chaos-fault'],
        headers,
        requestBody: parsedBody,
        responseBody: decision.errorBody,
        settings,
      });
      persistTraceAndGuardrails(store, bus, trace, settings, req.socket.localPort);

      res.writeHead(decision.statusCode, {
        'content-type': 'application/json',
        'x-glassbox-trace-id': trace.id,
        'x-glassbox-chaos': 'injected',
      });
      res.end(JSON.stringify(decision.errorBody));
      return;
    }
  }

  // 2. Smart Model Routing & Aliasing
  const estimatedInTokens =
    estimateTokens(parsedReq.systemPrompt) +
    parsedReq.messages.reduce((s, m) => s + estimateTokens(m.content) + 4, 0);
  const routeDecision = resolveModelRoute(
    parsedReq.model,
    estimatedInTokens,
    parsedReq.tools.length > 0,
    settings.routing,
  );

  let activeBody = parsedBody;
  let activeBodyBuf = rawBodyBuf;
  let activeModel = parsedReq.model;
  let activeProvider: Provider = provider;
  if (
    routeDecision.reason !== 'direct' &&
    routeDecision.resolvedModel &&
    routeDecision.resolvedModel !== parsedReq.model
  ) {
    const routedProvider = !isExplicitTarget
      ? inferProviderFromModelName(routeDecision.resolvedModel, provider)
      : provider;
    if (isSameProtocolProvider(provider, routedProvider)) {
      activeModel = routeDecision.resolvedModel;
      activeProvider = routedProvider;
      if (provider === 'gemini') {
        activePathname = rewriteGeminiEndpointModel(activePathname, routeDecision.resolvedModel);
      } else {
        activeBody = rewriteRequestBodyModel(activeBody, routeDecision.resolvedModel);
        activeBodyBuf = Buffer.from(JSON.stringify(activeBody), 'utf8');
        bodyRewritten = true;
      }
      parsedReq = parseProviderRequest(activeProvider, activeBody, activePathname);
      tags.push(`routed:${routeDecision.reason}`);
    } else {
      tags.push(`route-skipped:${routeDecision.resolvedModel}`);
    }
  }

  const computeKeyFor = (p: Provider, ep: string, m: string) =>
    computeCassetteKey({
      provider: p,
      endpoint: ep,
      model: m,
      systemPrompt: parsedReq.systemPrompt,
      messages: parsedReq.messages,
      tools: parsedReq.tools,
      temperature: parsedReq.temperature,
      stream: parsedReq.stream,
    });

  const cassetteKey = computeKeyFor(activeProvider, activePathname, activeModel);

  // 3. Check Cassette Cache when in replay mode
  if (settings.proxyMode === 'replay') {
    const cassette = store.findCassette(cassetteKey);
    if (cassette) {
      store.recordCassetteHit(cassette.id);
      const durationMs = Math.max(1, Date.now() - startedMs);

      if (cassette.streamed && cassette.sseChunks && cassette.sseChunks.length > 0) {
        const ssePayload = cassette.sseChunks.join('');
        const parsedRes = parseProviderResponse(activeProvider, ssePayload, true);
        const trace = finalizeTrace({
          traceId,
          sessionId,
          parentTraceId,
          agentName,
          provider: activeProvider,
          model: parsedRes.model ?? cassette.model,
          endpoint: activePathname,
          method,
          status: 'cached',
          httpStatus: cassette.httpStatus,
          streamed: true,
          cacheHit: true,
          chaosInjected: false,
          startedAt,
          durationMs,
          ttftMs: 1,
          parsedReq,
          parsedRes,
          tags: [...tags, 'cassette-hit'],
          headers,
          requestBody: activeBody,
          responseBody: { streamed: true, cachedChunks: cassette.sseChunks.length },
          settings,
        });
        persistTraceAndGuardrails(store, bus, trace, settings, req.socket.localPort);

        const replayHeaders: Record<string, string> = {};
        for (const [k, v] of Object.entries(cassette.responseHeaders || {})) {
          const lower = k.toLowerCase();
          if (
            lower !== 'content-length' &&
            lower !== 'transfer-encoding' &&
            lower !== 'content-encoding'
          ) {
            replayHeaders[k] = v;
          }
        }
        replayHeaders['content-type'] = 'text/event-stream; charset=utf-8';
        replayHeaders['cache-control'] = 'no-cache';
        replayHeaders['x-glassbox-trace-id'] = trace.id;
        replayHeaders['x-glassbox-cache'] = 'HIT';

        res.writeHead(cassette.httpStatus, replayHeaders);
        for (const chunk of cassette.sseChunks) {
          if (res.destroyed || res.writableEnded) break;
          res.write(chunk);
        }
        res.end();
        return;
      }

      const parsedRes = parseProviderResponse(activeProvider, cassette.responseBody, false);
      const trace = finalizeTrace({
        traceId,
        sessionId,
        parentTraceId,
        agentName,
        provider: activeProvider,
        model: parsedRes.model ?? cassette.model,
        endpoint: activePathname,
        method,
        status: 'cached',
        httpStatus: cassette.httpStatus,
        streamed: false,
        cacheHit: true,
        chaosInjected: false,
        startedAt,
        durationMs,
        ttftMs: null,
        parsedReq,
        parsedRes,
        tags: [...tags, 'cassette-hit'],
        headers,
        requestBody: activeBody,
        responseBody: cassette.responseBody,
        settings,
      });
      persistTraceAndGuardrails(store, bus, trace, settings, req.socket.localPort);

      res.writeHead(cassette.httpStatus, {
        'content-type': 'application/json',
        'x-glassbox-trace-id': trace.id,
        'x-glassbox-cache': 'HIT',
      });
      res.end(JSON.stringify(cassette.responseBody));
      return;
    }

    if (settings.security.strictReplay) {
      const durationMs = Math.max(1, Date.now() - startedMs);
      const errMsg = `Strict replay cassette miss for ${activeProvider}/${activeModel} (${activePathname}).`;
      const errorBody = {
        error: { message: errMsg, type: 'cassette_miss', cacheKey: cassetteKey },
      };
      const trace = finalizeTrace({
        traceId,
        sessionId,
        parentTraceId,
        agentName,
        provider: activeProvider,
        model: activeModel,
        endpoint: activePathname,
        method,
        status: 'error',
        httpStatus: 404,
        streamed: false,
        cacheHit: false,
        chaosInjected: false,
        startedAt,
        durationMs,
        ttftMs: null,
        parsedReq,
        parsedRes: {
          outputText: '',
          outputThinking: '',
          outputToolCalls: [],
          inputTokens: 0,
          outputTokens: 0,
          cachedTokens: 0,
          errorMessage: errMsg,
        },
        tags: [...tags, 'cassette-miss'],
        headers,
        requestBody: activeBody,
        responseBody: errorBody,
        settings,
      });
      persistTraceAndGuardrails(store, bus, trace, settings, req.socket.localPort);
      res.writeHead(404, {
        'content-type': 'application/json',
        'x-glassbox-trace-id': trace.id,
        'x-glassbox-cache': 'MISS',
      });
      res.end(JSON.stringify(errorBody));
      return;
    }
  }

  // 4. Forward to Upstream (with Retry, Safe Fallback Chains, Abort Propagation & Timeout)
  const candidateModels = settings.routing.enabled
    ? [activeModel, ...routeDecision.fallbackModels]
    : [activeModel];
  const maxRetries = settings.routing.enabled
    ? Math.max(0, Math.min(4, settings.routing.maxRetries ?? 1))
    : 0;
  const baseRetryDelayMs = Math.max(50, settings.routing.retryDelayMs ?? 300);

  const abortController = new AbortController();
  const onClientClose = () => {
    if (!res.writableEnded) {
      abortController.abort(new Error('Client disconnected'));
    }
  };
  res.once('close', onClientClose);

  const upstreamTimeoutMs =
    typeof settings.security.upstreamTimeoutMs === 'number' &&
    settings.security.upstreamTimeoutMs >= 0
      ? settings.security.upstreamTimeoutMs
      : 600_000;
  const timeoutTimer =
    upstreamTimeoutMs > 0
      ? setTimeout(
          () => abortController.abort(new Error(`Upstream timeout after ${upstreamTimeoutMs}ms`)),
          upstreamTimeoutMs,
        )
      : null;
  if (timeoutTimer && typeof timeoutTimer.unref === 'function') {
    timeoutTimer.unref();
  }

  let upstreamRes: Response | null = null;
  let lastError: Error | null = null;
  let usedTargetUrl = initialTargetUrl;
  let finalModel = activeModel;
  let finalProvider: Provider = activeProvider;
  let finalPathname = activePathname;
  let sseStarted = false;

  try {
    outer: for (let mIdx = 0; mIdx < candidateModels.length; mIdx++) {
      const candidateModel = candidateModels[mIdx]!;
      let candidateProvider = finalProvider;
      let candidatePathname = finalPathname;

      if (mIdx > 0) {
        if (!isExplicitTarget) {
          const inferred = inferProviderFromModelName(candidateModel, provider);
          if (!isSameProtocolProvider(provider, inferred)) {
            tags.push(`fallback-skipped:${candidateModel}`);
            continue outer;
          }
          candidateProvider = inferred;
        }
        tags.push(`fallback:${finalModel}->${candidateModel}`);
        if (candidateProvider === 'gemini') {
          candidatePathname = rewriteGeminiEndpointModel(urlObj.pathname, candidateModel);
        } else {
          activeBody = rewriteRequestBodyModel(activeBody, candidateModel);
          activeBodyBuf = Buffer.from(JSON.stringify(activeBody), 'utf8');
          bodyRewritten = true;
        }
        finalModel = candidateModel;
        finalProvider = candidateProvider;
        finalPathname = candidatePathname;
        parsedReq = parseProviderRequest(finalProvider, activeBody, finalPathname);
      }

      const { targetUrl: candidateUrl } = resolveUpstreamTarget(
        finalPathname,
        urlObj.search,
        headers,
        finalProvider,
        settings,
      );
      usedTargetUrl = candidateUrl;

      // Re-validate fallback target URLs against SSRF guard
      if (mIdx > 0 || candidateUrl !== initialTargetUrl) {
        const candidateSsrf = await validateProxyTargetUrlWithDns(
          candidateUrl,
          settings.security.allowPrivateUpstreams,
          trustedOrigins,
        );
        if (!candidateSsrf.allowed) {
          lastError = new Error(candidateSsrf.reason || 'Fallback target blocked by SSRF guard.');
          tags.push(`fallback-ssrf-blocked:${candidateModel}`);
          continue outer;
        }
      }

      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        if (abortController.signal.aborted) {
          lastError = new Error('Client aborted request');
          break outer;
        }
        try {
          const attemptRes = await fetch(candidateUrl, {
            method,
            headers: buildForwardHeaders(headers, candidateUrl, bodyRewritten),
            redirect: 'manual',
            signal: abortController.signal,
            body:
              method === 'GET' || method === 'HEAD'
                ? undefined
                : (new Uint8Array(activeBodyBuf) as unknown as NonNullable<
                    Parameters<typeof fetch>[1]
                  >['body']),
          });

          upstreamRes = attemptRes;
          lastError = null;

          const hasMoreAttempts = attempt < maxRetries;
          const hasFallback = mIdx < candidateModels.length - 1;
          if (
            settings.routing.enabled &&
            isRetryableHttpStatus(attemptRes.status) &&
            (hasMoreAttempts || hasFallback)
          ) {
            const retryAfterMs = parseRetryAfterMs(attemptRes.headers.get('retry-after'));
            await attemptRes.text().catch(() => '');
            if (hasMoreAttempts) {
              tags.push(`retry:${attempt + 1}`);
              await sleep(retryAfterMs ?? baseRetryDelayMs * (attempt + 1));
              continue;
            }
            continue outer;
          }

          break outer;
        } catch (err) {
          lastError = err as Error;
          upstreamRes = null;
          if (abortController.signal.aborted) {
            break outer;
          }
          const hasMoreAttempts = attempt < maxRetries;
          const hasFallback = mIdx < candidateModels.length - 1;
          if (settings.routing.enabled && hasMoreAttempts) {
            tags.push(`retry:${attempt + 1}`);
            await sleep(baseRetryDelayMs * (attempt + 1));
            continue;
          }
          if (settings.routing.enabled && hasFallback) {
            continue outer;
          }
          break outer;
        }
      }
    }

    if (!upstreamRes) {
      const durationMs = Math.max(1, Date.now() - startedMs);
      const errMsg = `Upstream proxy error (${usedTargetUrl}): ${lastError?.message ?? 'Unknown network error'}`;
      const trace = finalizeTrace({
        traceId,
        sessionId,
        parentTraceId,
        agentName,
        provider: finalProvider,
        model: finalModel,
        endpoint: finalPathname,
        method,
        status: 'error',
        httpStatus: 502,
        streamed: false,
        cacheHit: false,
        chaosInjected: false,
        startedAt,
        durationMs,
        ttftMs: null,
        parsedReq,
        parsedRes: {
          outputText: '',
          outputThinking: '',
          outputToolCalls: [],
          inputTokens: 0,
          outputTokens: 0,
          cachedTokens: 0,
          errorMessage: errMsg,
        },
        tags,
        headers,
        requestBody: activeBody,
        responseBody: { error: { message: errMsg } },
        settings,
      });

      persistTraceAndGuardrails(store, bus, trace, settings, req.socket.localPort);

      if (!res.writableEnded && !res.destroyed) {
        res.writeHead(502, {
          'content-type': 'application/json',
          'x-glassbox-trace-id': trace.id,
        });
        res.end(JSON.stringify({ error: { message: errMsg, type: 'proxy_error' } }));
      }
      return;
    }

    const contentType = upstreamRes.headers.get('content-type') || 'application/json';
    const isSse = contentType.includes('text/event-stream');

    const responseHeadersOut: Record<string, string> = {};
    upstreamRes.headers.forEach((value, key) => {
      const lower = key.toLowerCase();
      if (
        lower === 'content-encoding' ||
        lower === 'transfer-encoding' ||
        lower === 'content-length'
      ) {
        return;
      }
      responseHeadersOut[key] = value;
    });
    responseHeadersOut['x-glassbox-trace-id'] = traceId;
    responseHeadersOut['x-glassbox-cache'] = 'MISS';
    if (finalModel !== routeDecision.originalModel) {
      responseHeadersOut['x-glassbox-routed-model'] = finalModel;
    }

    const finalCassetteKey = computeKeyFor(finalProvider, finalPathname, finalModel);

    if (isSse && upstreamRes.body) {
      sseStarted = true;
      res.writeHead(upstreamRes.status, responseHeadersOut);

      // Emit live streaming trace start event immediately
      const previewInput =
        parsedReq.messages.findLast((m) => m.role === 'user')?.content.slice(0, 120) ||
        parsedReq.systemPrompt.slice(0, 120) ||
        finalPathname;
      bus.emit('trace_start', {
        id: traceId,
        sessionId,
        agentName,
        provider: finalProvider,
        model: finalModel,
        endpoint: finalPathname,
        status: 'streaming',
        httpStatus: upstreamRes.status,
        streamed: true,
        startedAt,
        previewInput,
        tags,
      });

      const reader = upstreamRes.body.getReader();
      const decoder = new TextDecoder();
      const sseChunks: string[] = [];
      const maxSseBytes = Math.max(
        256 * 1024,
        settings.security.maxBodyBytes || 10 * 1024 * 1024,
      );
      let sseBufferedBytes = 0;
      let sseTruncatedByCap = false;
      let sseLineBuf = '';
      let ttftMs: number | null = null;
      let streamedText = '';
      let lastDeltaEmitMs = 0;
      let corruptedByChaos = false;
      const shouldCorruptStream = chaosActive && Boolean(settings.chaos.corruptStream);

      try {
        while (true) {
          if (abortController.signal.aborted || res.destroyed || res.writableEnded) {
            await reader.cancel().catch(() => {});
            break;
          }
          const { value, done } = await reader.read();
          if (done) break;
          if (ttftMs === null) {
            ttftMs = Math.max(1, Date.now() - startedMs);
          }
          const chunkText = decoder.decode(value, { stream: true });
          if (sseBufferedBytes + value.byteLength <= maxSseBytes) {
            sseChunks.push(chunkText);
            sseBufferedBytes += value.byteLength;
          } else {
            sseTruncatedByCap = true;
          }

          if (!res.destroyed && !res.writableEnded) {
            res.write(value);
          }

          // Line-buffered incremental SSE parsing so TCP packet splits never drop deltas
          sseLineBuf += chunkText;
          const splitLines = sseLineBuf.split(/\r?\n/);
          sseLineBuf = splitLines.pop() ?? '';
          const delta = extractSseIncrementalText(splitLines);
          if (delta) {
            streamedText += delta;
            const nowMs = Date.now();
            if (nowMs - lastDeltaEmitMs >= 100) {
              lastDeltaEmitMs = nowMs;
              bus.emit('trace_delta', {
                id: traceId,
                outputText: streamedText,
                ttftMs,
                elapsedMs: nowMs - startedMs,
              });
            }
          }

          if (shouldCorruptStream && sseChunks.length >= 2) {
            corruptedByChaos = true;
            await reader.cancel().catch(() => {});
            break;
          }
        }
      } finally {
        reader.releaseLock();
      }

      const tail = decoder.decode();
      if (tail) {
        if (!sseTruncatedByCap) sseChunks.push(tail);
        sseLineBuf += tail;
      }
      if (sseLineBuf.trim()) {
        const tailDelta = extractSseIncrementalText([sseLineBuf]);
        if (tailDelta) streamedText += tailDelta;
      }

      if (!res.writableEnded && !res.destroyed) {
        res.end();
      }

      const durationMs = Math.max(1, Date.now() - startedMs);
      const rawSse = sseChunks.join('');
      const parsedRes = parseProviderResponse(finalProvider, rawSse, true);

      if (corruptedByChaos) {
        tags.push('chaos-corrupt-stream');
        parsedRes.errorMessage =
          parsedRes.errorMessage || 'Glassbox Chaos: SSE stream intentionally truncated mid-flight.';
      }
      if (sseTruncatedByCap) {
        tags.push('sse-buffer-capped');
      }

      const status: TraceStatus = corruptedByChaos
        ? 'chaos_injected'
        : upstreamRes.status >= 400 || parsedRes.errorMessage
          ? 'error'
          : 'ok';

      const trace = finalizeTrace({
        traceId,
        sessionId,
        parentTraceId,
        agentName,
        provider: finalProvider,
        model: parsedRes.model ?? finalModel,
        endpoint: finalPathname,
        method,
        status,
        httpStatus: upstreamRes.status,
        streamed: true,
        cacheHit: false,
        chaosInjected: corruptedByChaos,
        startedAt,
        durationMs,
        ttftMs,
        parsedReq,
        parsedRes,
        tags,
        headers,
        requestBody: activeBody,
        responseBody: {
          streamed: true,
          chunks: sseChunks.length,
          ...(sseTruncatedByCap ? { truncatedAtBytes: maxSseBytes } : {}),
        },
        settings,
      });

      persistTraceAndGuardrails(store, bus, trace, settings, req.socket.localPort);

      if (
        settings.proxyMode === 'record' &&
        upstreamRes.status < 400 &&
        !corruptedByChaos &&
        !sseTruncatedByCap
      ) {
        saveCassette(store, {
          cacheKey: finalCassetteKey,
          provider: finalProvider,
          model: trace.model,
          endpoint: finalPathname,
          streamed: true,
          httpStatus: upstreamRes.status,
          responseHeaders: responseHeadersOut,
          responseBody: trace.responseBody,
          sseChunks,
          inputTokens: trace.inputTokens,
          outputTokens: trace.outputTokens,
        });
      }
      return;
    }

    // Non-streaming response (binary-safe buffer handling)
    let resBuf = Buffer.from(await upstreamRes.arrayBuffer());
    const textLike = isTextContentType(contentType);
    const resText = textLike ? resBuf.toString('utf8') : '';
    let resJson: unknown = textLike
      ? resText
      : { binary: true, contentType, bytes: resBuf.byteLength };
    if (contentType.toLowerCase().includes('json')) {
      try {
        resJson = JSON.parse(resText);
      } catch {
        resJson = { raw: resText };
      }
    }

    let finalHttpStatus = upstreamRes.status;
    let parsedRes = textLike
      ? parseProviderResponse(finalProvider, resJson, false)
      : {
          outputText: '',
          outputThinking: '',
          outputToolCalls: [],
          inputTokens: 0,
          outputTokens: 0,
          cachedTokens: 0,
          errorMessage: upstreamRes.status >= 400 ? `HTTP ${upstreamRes.status}` : null,
        };

    // 4b. Response-Side In-Flight Breakpoints (non-streaming responses)
    if (breakpoints && textLike) {
      const bpConfig = store.getSettings().breakpoints;
      const matchTools =
        parsedRes.outputToolCalls.length > 0
          ? [
              ...parsedReq.tools,
              ...parsedRes.outputToolCalls.map((tc) => ({ name: tc.name })),
            ]
          : parsedReq.tools;
      const matchedResRule = breakpoints.matchRule(bpConfig, {
        provider: finalProvider,
        model: parsedRes.model ?? finalModel,
        agentName,
        tools: matchTools,
        phase: 'response',
      });

      if (matchedResRule) {
        let pauseHandle: ReturnType<BreakpointManager['pauseResponse']>;
        try {
          pauseHandle = breakpoints.pauseResponse({
            traceId,
            rule: matchedResRule,
            sessionId,
            agentName,
            provider: finalProvider,
            model: parsedRes.model ?? finalModel,
            endpoint: finalPathname,
            method,
            headers,
            requestBody: activeBody,
            responseStatusCode: upstreamRes.status,
            responseBody: resJson,
            timeoutSec: bpConfig.timeoutSec,
          });
        } catch (err) {
          if (err instanceof BreakpointQueueFullError) {
            if (!res.writableEnded && !res.destroyed) {
              res.writeHead(503, { 'content-type': 'application/json' });
              res.end(
                JSON.stringify({
                  error: { message: err.message, type: 'breakpoint_queue_full' },
                }),
              );
            }
            return;
          }
          throw err;
        }

        const { pending, wait } = pauseHandle;
        const onResClientDrop = () => {
          if (!res.writableEnded) {
            breakpoints.abortIfPending(pending.id);
          }
        };
        res.once('close', onResClientDrop);
        if (res.destroyed || res.writableEnded) {
          breakpoints.abortIfPending(pending.id);
        }

        bus.emit('breakpoint_paused', pending);
        const resolution = await wait;
        res.off('close', onResClientDrop);
        bus.emit('breakpoint_resolved', { id: pending.id, action: resolution.action });

        if (resolution.action === 'abort') {
          const statusCode = resolution.abortStatusCode ?? 499;
          const msg =
            resolution.abortMessage || 'Aborted by developer at Glassbox Response Breakpoint.';
          const errBody = { error: { message: msg, type: 'breakpoint_response_aborted' } };
          const trace = finalizeTrace({
            traceId,
            sessionId,
            parentTraceId,
            agentName,
            provider: finalProvider,
            model: parsedRes.model ?? finalModel,
            endpoint: finalPathname,
            method,
            status: 'error',
            httpStatus: statusCode,
            streamed: false,
            cacheHit: false,
            chaosInjected: false,
            startedAt,
            durationMs: Math.max(1, Date.now() - startedMs),
            ttftMs: null,
            parsedReq,
            parsedRes: {
              ...parsedRes,
              outputText: '',
              outputThinking: '',
              outputToolCalls: [],
              errorMessage: msg,
            },
            tags: [...tags, 'breakpoint-response-aborted'],
            headers,
            requestBody: activeBody,
            responseBody: errBody,
            settings,
          });
          persistTraceAndGuardrails(store, bus, trace, settings, req.socket.localPort);
          if (!res.writableEnded && !res.destroyed) {
            res.writeHead(statusCode, {
              'content-type': 'application/json',
              'x-glassbox-trace-id': trace.id,
              'x-glassbox-breakpoint': 'response-aborted',
            });
            res.end(JSON.stringify(errBody));
          }
          return;
        }

        if (resolution.action === 'mock') {
          const mockStatus = resolution.mockStatusCode ?? 200;
          const mockBody =
            resolution.mockBody !== undefined
              ? resolution.mockBody
              : {
                  id: `mock_${traceId}`,
                  object: 'chat.completion',
                  model: parsedRes.model ?? finalModel,
                  choices: [
                    {
                      index: 0,
                      message: {
                        role: 'assistant',
                        content: '[Response Mocked at Glassbox Breakpoint]',
                      },
                      finish_reason: 'stop',
                    },
                  ],
                  usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 },
                };
          const mockParsedRes = parseProviderResponse(finalProvider, mockBody, false);
          const trace = finalizeTrace({
            traceId,
            sessionId,
            parentTraceId,
            agentName,
            provider: finalProvider,
            model: mockParsedRes.model ?? finalModel,
            endpoint: finalPathname,
            method,
            status: mockStatus >= 400 || mockParsedRes.errorMessage ? 'error' : 'ok',
            httpStatus: mockStatus,
            streamed: false,
            cacheHit: false,
            chaosInjected: false,
            startedAt,
            durationMs: Math.max(1, Date.now() - startedMs),
            ttftMs: null,
            parsedReq,
            parsedRes: mockParsedRes,
            tags: [...tags, 'breakpoint-response-mocked'],
            headers,
            requestBody: activeBody,
            responseBody: mockBody,
            settings,
          });
          persistTraceAndGuardrails(store, bus, trace, settings, req.socket.localPort);
          if (!res.writableEnded && !res.destroyed) {
            res.writeHead(mockStatus, {
              'content-type': 'application/json',
              'x-glassbox-trace-id': trace.id,
              'x-glassbox-breakpoint': 'response-mocked',
            });
            res.end(JSON.stringify(mockBody));
          }
          return;
        }

        // action === 'resume' (optionally with mutated response body / status)
        const hasModifiedStatus =
          typeof resolution.modifiedStatusCode === 'number' &&
          Number.isFinite(resolution.modifiedStatusCode);
        const nextStatus = hasModifiedStatus
          ? Math.trunc(resolution.modifiedStatusCode!)
          : upstreamRes.status;

        if (resolution.modifiedBody !== undefined) {
          resJson = resolution.modifiedBody;
          resBuf = Buffer.from(
            typeof resJson === 'string' && !contentType.toLowerCase().includes('json')
              ? resJson
              : JSON.stringify(resJson),
            'utf8',
          );
          if (typeof resJson !== 'string') {
            responseHeadersOut['content-type'] = 'application/json; charset=utf-8';
          }
          finalHttpStatus = nextStatus;
          parsedRes = parseProviderResponse(finalProvider, resJson, false);
          responseHeadersOut['x-glassbox-breakpoint'] = 'response-edited';
          tags.push('breakpoint-response-edited');
        } else if (hasModifiedStatus && nextStatus !== upstreamRes.status) {
          finalHttpStatus = nextStatus;
          responseHeadersOut['x-glassbox-breakpoint'] = 'response-edited';
          tags.push('breakpoint-response-edited');
        } else {
          responseHeadersOut['x-glassbox-breakpoint'] = 'response-resumed';
          tags.push('breakpoint-response-resumed');
        }
      }
    }

    const durationMs = Math.max(1, Date.now() - startedMs);
    const status: TraceStatus =
      finalHttpStatus >= 400 || parsedRes.errorMessage ? 'error' : 'ok';

    const trace = finalizeTrace({
      traceId,
      sessionId,
      parentTraceId,
      agentName,
      provider: finalProvider,
      model: parsedRes.model ?? finalModel,
      endpoint: finalPathname,
      method,
      status,
      httpStatus: finalHttpStatus,
      streamed: false,
      cacheHit: false,
      chaosInjected: false,
      startedAt,
      durationMs,
      ttftMs: null,
      parsedReq,
      parsedRes,
      tags,
      headers,
      requestBody: activeBody,
      responseBody: resJson,
      settings,
    });

    persistTraceAndGuardrails(store, bus, trace, settings, req.socket.localPort);

    if (settings.proxyMode === 'record' && finalHttpStatus < 400 && textLike) {
      saveCassette(store, {
        cacheKey: finalCassetteKey,
        provider: finalProvider,
        model: trace.model,
        endpoint: finalPathname,
        streamed: false,
        httpStatus: finalHttpStatus,
        responseHeaders: responseHeadersOut,
        responseBody: resJson,
        sseChunks: null,
        inputTokens: trace.inputTokens,
        outputTokens: trace.outputTokens,
      });
    }

    if (!res.writableEnded && !res.destroyed) {
      res.writeHead(finalHttpStatus, responseHeadersOut);
      res.end(resBuf);
    }
  } catch (err) {
    const durationMs = Math.max(1, Date.now() - startedMs);
    const errMsg = `Upstream proxy error (${usedTargetUrl}): ${(err as Error).message}`;
    const trace = finalizeTrace({
      traceId,
      sessionId,
      parentTraceId,
      agentName,
      provider: finalProvider,
      model: finalModel,
      endpoint: finalPathname,
      method,
      status: 'error',
      httpStatus: 502,
      streamed: sseStarted,
      cacheHit: false,
      chaosInjected: false,
      startedAt,
      durationMs,
      ttftMs: null,
      parsedReq,
      parsedRes: {
        outputText: '',
        outputThinking: '',
        outputToolCalls: [],
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        errorMessage: errMsg,
      },
      tags,
      headers,
      requestBody: activeBody,
      responseBody: { error: { message: errMsg } },
      settings,
    });

    persistTraceAndGuardrails(store, bus, trace, settings, req.socket.localPort);

    if (!res.writableEnded && !res.destroyed) {
      if (!res.headersSent) {
        res.writeHead(502, {
          'content-type': 'application/json',
          'x-glassbox-trace-id': trace.id,
        });
        res.end(JSON.stringify({ error: { message: errMsg, type: 'proxy_error' } }));
      } else if (sseStarted) {
        res.write(
          `event: error\ndata: ${JSON.stringify({ error: { message: errMsg, type: 'proxy_error' } })}\n\n`,
        );
        res.end();
      } else {
        res.end();
      }
    }
  } finally {
    res.off('close', onClientClose);
    if (timeoutTimer) clearTimeout(timeoutTimer);
  }
}

export function finalizeTrace(input: {
  traceId: string;
  sessionId: string;
  parentTraceId: string | null;
  agentName: string;
  provider: Provider;
  model: string;
  endpoint: string;
  method: string;
  status: TraceStatus;
  httpStatus: number;
  streamed: boolean;
  cacheHit: boolean;
  chaosInjected: boolean;
  startedAt: string;
  durationMs: number;
  ttftMs: number | null;
  parsedReq: ReturnType<typeof parseProviderRequest>;
  parsedRes: ReturnType<typeof parseProviderResponse>;
  tags: string[];
  headers: Record<string, string>;
  requestBody: unknown;
  responseBody: unknown;
  settings: GlassboxSettings;
}): TraceRecord {
  const redactionCfg = input.settings.redaction;

  // Scrub auth/API-key headers separately so standard Authorization/x-api-key/api-key headers
  // are always redacted from storage WITHOUT inflating payload redactionCount or PII_LEAK alerts.
  const headersRedacted = redactJson(input.headers, redactionCfg);
  const scrubbedHeaders: Record<string, string> = { ...headersRedacted.redacted };
  for (const [k, v] of Object.entries(scrubbedHeaders)) {
    if (
      k.toLowerCase() === 'api-key' &&
      typeof v === 'string' &&
      v.trim().length > 0 &&
      !v.includes('[REDACTED:')
    ) {
      scrubbedHeaders[k] = '[REDACTED:HEADER_SECRET]';
    }
  }

  const reqPayloadRedacted = redactJson(
    {
      systemPrompt: input.parsedReq.systemPrompt,
      messages: input.parsedReq.messages,
      tools: input.parsedReq.tools,
    },
    redactionCfg,
  );
  const rawReqBodyRedacted = redactJson(input.requestBody, redactionCfg);

  const resPayloadRedacted = redactJson(
    {
      outputText: input.parsedRes.outputText,
      outputThinking: input.parsedRes.outputThinking,
      outputToolCalls: input.parsedRes.outputToolCalls,
      errorMessage: input.parsedRes.errorMessage,
    },
    redactionCfg,
  );
  const rawResBodyRedacted = redactJson(input.responseBody, redactionCfg);

  // Count PII/secrets from structured prompt/tool/output fields (avoiding double-count with raw body);
  // fall back to raw body redactions only if structured fields had none (e.g. non-standard custom payloads).
  const reqCount =
    reqPayloadRedacted.redactionCount > 0
      ? reqPayloadRedacted.redactionCount
      : rawReqBodyRedacted.redactionCount;
  const resCount =
    resPayloadRedacted.redactionCount > 0
      ? resPayloadRedacted.redactionCount
      : rawResBodyRedacted.redactionCount;
  const redactionCount = reqCount + resCount;
  const redactedCategories = Array.from(
    new Set([
      ...(reqPayloadRedacted.redactionCount > 0
        ? reqPayloadRedacted.categories
        : rawReqBodyRedacted.categories),
      ...(resPayloadRedacted.redactionCount > 0
        ? resPayloadRedacted.categories
        : rawResBodyRedacted.categories),
    ]),
  );

  const estimatedIn =
    estimateTokens(reqPayloadRedacted.redacted.systemPrompt) +
    reqPayloadRedacted.redacted.messages.reduce((s, m) => s + estimateTokens(m.content) + 4, 0);
  const inputTokens =
    input.parsedRes.inputTokens > 0 ? input.parsedRes.inputTokens : estimatedIn;
  const outputTokens =
    input.parsedRes.outputTokens > 0
      ? input.parsedRes.outputTokens
      : estimateTokens(resPayloadRedacted.redacted.outputText);
  const cachedTokens = input.parsedRes.cachedTokens || 0;
  const cacheCreationTokens =
    (input.parsedRes as { cacheCreationTokens?: number }).cacheCreationTokens || 0;

  const costUsd = input.cacheHit
    ? 0
    : calculateCost(
        input.model,
        inputTokens,
        outputTokens,
        cachedTokens,
        input.provider,
        input.settings.customPricing,
        cacheCreationTokens,
      );

  const analysis = analyzeContext({
    systemPrompt: reqPayloadRedacted.redacted.systemPrompt,
    messages: reqPayloadRedacted.redacted.messages,
    tools: reqPayloadRedacted.redacted.tools,
    model: input.model,
    provider: input.provider,
    reportedInputTokens: inputTokens,
    costUsd,
    outputText:
      input.status === 'error' || input.status === 'chaos_injected'
        ? undefined
        : resPayloadRedacted.redacted.outputText,
    outputToolCallsCount: resPayloadRedacted.redacted.outputToolCalls.length,
    redactionCount,
  });

  const warnings = [...analysis.warnings];
  if (
    input.provider === 'anthropic' &&
    input.requestBody &&
    typeof input.requestBody === 'object' &&
    !Array.isArray(input.requestBody)
  ) {
    const cacheControlWarnings = lintAnthropicCacheControl(
      input.requestBody,
      analysis.breakdown.totalInputTokens,
      input.model,
    );
    if (cacheControlWarnings.length > 0) {
      warnings.push(...cacheControlWarnings);
    }
  }

  const genMs = Math.max(40, input.durationMs - (input.ttftMs ?? 0));
  const tps =
    outputTokens > 0 ? Math.round((outputTokens / (genMs / 1000)) * 10) / 10 : null;

  return {
    id: input.traceId,
    sessionId: input.sessionId,
    parentTraceId: input.parentTraceId,
    agentName: input.agentName,
    provider: input.provider,
    model: input.model,
    endpoint: input.endpoint,
    method: input.method,
    status: input.status,
    httpStatus: input.httpStatus,
    streamed: input.streamed,
    cacheHit: input.cacheHit,
    chaosInjected: input.chaosInjected,
    startedAt: input.startedAt,
    completedAt: new Date(new Date(input.startedAt).getTime() + input.durationMs).toISOString(),
    durationMs: input.durationMs,
    ttftMs: input.ttftMs,
    tps,
    inputTokens,
    outputTokens,
    cachedTokens,
    cacheCreationTokens,
    totalTokens: inputTokens + outputTokens,
    costUsd,
    temperature: input.parsedReq.temperature,
    systemPrompt: reqPayloadRedacted.redacted.systemPrompt,
    messages: reqPayloadRedacted.redacted.messages,
    tools: reqPayloadRedacted.redacted.tools,
    outputText: resPayloadRedacted.redacted.outputText,
    outputThinking: resPayloadRedacted.redacted.outputThinking,
    outputToolCalls: resPayloadRedacted.redacted.outputToolCalls,
    contextBreakdown: analysis.breakdown,
    warnings,
    redactionCount,
    redactedCategories,
    tags: Array.from(new Set(input.tags)),
    starred: false,
    notes: '',
    requestHeaders: scrubbedHeaders,
    requestBody: rawReqBodyRedacted.redacted,
    responseBody: rawResBodyRedacted.redacted,
    errorMessage: resPayloadRedacted.redacted.errorMessage,
  };
}

export function persistTraceAndGuardrails(
  store: GlassboxStore,
  bus: TraceEventBus,
  trace: TraceRecord,
  settings: GlassboxSettings,
  studioPort?: number,
): void {
  // Run Prompt Cache-Busting Detector against previous turn in the same session
  const prevTrace = store.getLatestTraceForSession(trace.sessionId, trace.id);
  if (prevTrace) {
    const cacheBreak = analyzePromptCacheBreak(prevTrace, trace);
    if (cacheBreak) {
      trace.warnings = [...trace.warnings, buildCacheBreakWarning(cacheBreak)];
    }
  }

  store.insertTrace(trace);
  // Broadcast lightweight TraceSummary instead of multi-MB raw request/response JSON blobs
  bus.emit('trace', store.toTraceSummary(trace));

  // Automatic retention pruning every 25 inserts when enabled
  retentionInsertCounter++;
  if (settings.retention.enabled && retentionInsertCounter % 25 === 0) {
    store.pruneTraces(settings.retention);
  }

  const sessionCost = store.getSessionCostUsd(trace.sessionId);
  const dailyCost = store.getDailyCostUsd();
  const alerts = evaluatePostTraceGuardrails(
    settings.guardrails,
    trace,
    sessionCost,
    dailyCost,
  );
  for (const alert of alerts) {
    store.insertAlert(alert);
    bus.emit('alert', alert);
    if (settings.guardrails.webhookUrl) {
      void dispatchAlertWebhook(
        settings.guardrails.webhookUrl,
        alert,
        settings.security.allowPrivateUpstreams,
        studioPort,
      );
    }
  }
}

function saveCassette(
  store: GlassboxStore,
  data: Omit<CassetteRecord, 'id' | 'hitCount' | 'createdAt' | 'lastUsedAt'>,
): void {
  const now = new Date().toISOString();
  const existing = store.findCassette(data.cacheKey);
  store.upsertCassette({
    id: existing?.id ?? `cas_${randomUUID().slice(0, 12)}`,
    ...data,
    hitCount: existing?.hitCount ?? 0,
    createdAt: existing?.createdAt ?? now,
    lastUsedAt: now,
  });
}
