import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  analyzePromptCacheBreak,
  buildCacheBreakWarning,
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
  resolveModelRoute,
  rewriteRequestBodyModel,
} from '../core/routing.js';
import {
  collectConfiguredUpstreamHosts,
  validateProxyTargetUrl,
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
import type { BreakpointManager } from './breakpoints.js';
import type { TraceEventBus } from './events.js';

let retentionInsertCounter = 0;

export class PayloadTooLargeError extends Error {
  public readonly statusCode = 413;
  constructor(maxBytes: number) {
    super(`Request payload exceeded maximum allowed size of ${Math.round(maxBytes / (1024 * 1024) * 10) / 10} MB.`);
    this.name = 'PayloadTooLargeError';
  }
}

export function isProxyPath(pathname: string): boolean {
  return (
    pathname.startsWith('/v1/chat/completions') ||
    pathname.startsWith('/v1/responses') ||
    pathname.startsWith('/v1/embeddings') ||
    pathname.startsWith('/v1/messages') ||
    pathname.startsWith('/v1beta/') ||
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

    req.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      totalBytes += buf.length;
      if (maxBytes > 0 && totalBytes > maxBytes) {
        settled = true;
        req.pause();
        reject(new PayloadTooLargeError(maxBytes));
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (!settled) {
        settled = true;
        resolve(Buffer.concat(chunks));
      }
    });
    req.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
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
): Record<string, string> {
  const hopByHop = new Set([
    'host',
    'connection',
    'content-length',
    'transfer-encoding',
    'keep-alive',
    'accept-encoding',
    'x-glassbox-session',
    'x-glassbox-agent',
    'x-glassbox-parent-id',
    'x-glassbox-tags',
    'x-glassbox-upstream',
    'x-glassbox-token',
  ]);

  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(incoming)) {
    if (hopByHop.has(k.toLowerCase())) continue;
    out[k] = v;
  }

  try {
    out.host = new URL(targetUrl).host;
  } catch {
    // ignore
  }
  return out;
}

function extractSseIncrementalText(rawChunk: string): string {
  let out = '';
  for (const line of rawChunk.split(/\r?\n/)) {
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
      // Anthropic content_block_delta
      const delta = obj.delta as { text?: string; thinking?: string } | undefined;
      if (delta?.text) {
        out += delta.text;
        continue;
      }
      // Gemini candidates
      const candidates = obj.candidates as
        | Array<{ content?: { parts?: Array<{ text?: string }> } }>
        | undefined;
      const gText = candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('');
      if (gText) {
        out += gText;
      }
    } catch {
      // ignore partial SSE JSON frames
    }
  }
  return out;
}

export async function handleProxyRequest(
  req: IncomingMessage,
  res: ServerResponse,
  urlObj: URL,
  store: GlassboxStore,
  bus: TraceEventBus,
  breakpoints?: BreakpointManager,
): Promise<void> {
  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();
  const method = (req.method || 'POST').toUpperCase();
  const headers = normalizeHeaders(req.headers);
  const settings = store.getSettings();

  let rawBodyBuf: Buffer;
  try {
    rawBodyBuf = await readRawBody(req, settings.security.maxBodyBytes);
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

  const rawBodyText = rawBodyBuf.toString('utf8');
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

  let provider = detectProvider(
    urlObj.pathname,
    headers,
    modelHint,
    headers['x-glassbox-upstream'],
    parsedBody,
  );

  let parsedReq = parseProviderRequest(provider, parsedBody, urlObj.pathname);
  const sessionId =
    headers['x-glassbox-session'] || `sess_${randomUUID().slice(0, 10)}`;
  const agentName = headers['x-glassbox-agent'] || 'default-agent';
  const parentTraceId = headers['x-glassbox-parent-id'] || null;
  const tags = headers['x-glassbox-tags']
    ? headers['x-glassbox-tags']
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : [];

  const traceId = `tr_${randomUUID().slice(0, 12)}`;
  const { targetUrl: initialTargetUrl, cleanEndpoint } = resolveUpstreamTarget(
    urlObj.pathname,
    urlObj.search,
    headers,
    provider,
    settings,
  );

  // 0a. SSRF Protection Guard
  const trustedHosts = collectConfiguredUpstreamHosts(
    settings.upstreams as unknown as Record<string, string | undefined>,
  );
  const ssrfCheck = validateProxyTargetUrl(
    initialTargetUrl,
    settings.security.allowPrivateUpstreams,
    trustedHosts,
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
    persistTraceAndGuardrails(store, bus, trace, settings);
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
    bus.emit('trace', trace);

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
      void dispatchAlertWebhook(settings.guardrails.webhookUrl, blockAlert);
    }

    res.writeHead(402, {
      'content-type': 'application/json',
      'x-glassbox-trace-id': trace.id,
      'x-glassbox-guardrail': 'blocked',
    });
    res.end(JSON.stringify(errorBody));
    return;
  }

  // 0c. Interactive In-Flight Breakpoints
  if (breakpoints) {
    const matchedRule = breakpoints.matchRule(settings.breakpoints, {
      provider,
      model: parsedReq.model,
      agentName,
      tools: parsedReq.tools,
    });
    if (matchedRule) {
      const { pending, wait } = breakpoints.pauseRequest({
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
      bus.emit('breakpoint_paused', pending);
      const resolution = await wait;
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
        persistTraceAndGuardrails(store, bus, trace, settings);
        res.writeHead(statusCode, {
          'content-type': 'application/json',
          'x-glassbox-trace-id': trace.id,
          'x-glassbox-breakpoint': 'aborted',
        });
        res.end(JSON.stringify(errBody));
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
        persistTraceAndGuardrails(store, bus, trace, settings);
        res.writeHead(mockStatus, {
          'content-type': 'application/json',
          'x-glassbox-trace-id': trace.id,
          'x-glassbox-breakpoint': 'mocked',
        });
        res.end(JSON.stringify(mockBody));
        return;
      }

      // action === 'resume' (optionally with mutated request body)
      if (resolution.modifiedBody !== undefined) {
        parsedBody = resolution.modifiedBody;
        rawBodyBuf = Buffer.from(JSON.stringify(parsedBody), 'utf8');
        parsedReq = parseProviderRequest(provider, parsedBody, urlObj.pathname);
        tags.push('breakpoint-edited');
      } else {
        tags.push('breakpoint-resumed');
      }
    }
  }

  // 1. Check Chaos Injection when in chaos mode
  if (settings.proxyMode === 'chaos' || settings.chaos.enabled) {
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
      persistTraceAndGuardrails(store, bus, trace, settings);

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
  let activeModel = routeDecision.resolvedModel || parsedReq.model;
  if (
    routeDecision.reason !== 'direct' &&
    routeDecision.resolvedModel &&
    routeDecision.resolvedModel !== parsedReq.model
  ) {
    activeBody = rewriteRequestBodyModel(activeBody, routeDecision.resolvedModel);
    activeBodyBuf = Buffer.from(JSON.stringify(activeBody), 'utf8');
    parsedReq = parseProviderRequest(provider, activeBody, urlObj.pathname);
    tags.push(`routed:${routeDecision.reason}`);
  }

  const cassetteKey = computeCassetteKey({
    provider,
    endpoint: cleanEndpoint,
    model: activeModel,
    systemPrompt: parsedReq.systemPrompt,
    messages: parsedReq.messages,
    tools: parsedReq.tools,
    temperature: parsedReq.temperature,
    stream: parsedReq.stream,
  });

  // 3. Check Cassette Cache when in replay mode
  if (settings.proxyMode === 'replay') {
    const cassette = store.findCassette(cassetteKey);
    if (cassette) {
      store.recordCassetteHit(cassette.id);
      const durationMs = Math.max(1, Date.now() - startedMs);

      if (cassette.streamed && cassette.sseChunks && cassette.sseChunks.length > 0) {
        const ssePayload = cassette.sseChunks.join('');
        const parsedRes = parseProviderResponse(provider, ssePayload, true);
        const trace = finalizeTrace({
          traceId,
          sessionId,
          parentTraceId,
          agentName,
          provider,
          model: parsedRes.model ?? cassette.model,
          endpoint: cleanEndpoint,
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
        persistTraceAndGuardrails(store, bus, trace, settings);

        res.writeHead(cassette.httpStatus, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          'x-glassbox-trace-id': trace.id,
          'x-glassbox-cache': 'HIT',
        });
        for (const chunk of cassette.sseChunks) {
          res.write(chunk);
        }
        res.end();
        return;
      }

      const parsedRes = parseProviderResponse(provider, cassette.responseBody, false);
      const trace = finalizeTrace({
        traceId,
        sessionId,
        parentTraceId,
        agentName,
        provider,
        model: parsedRes.model ?? cassette.model,
        endpoint: cleanEndpoint,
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
      persistTraceAndGuardrails(store, bus, trace, settings);

      res.writeHead(cassette.httpStatus, {
        'content-type': 'application/json',
        'x-glassbox-trace-id': trace.id,
        'x-glassbox-cache': 'HIT',
      });
      res.end(JSON.stringify(cassette.responseBody));
      return;
    }
  }

  // 4. Forward to Upstream (with Retry & Automatic Fallback Chains)
  const candidateModels = settings.routing.enabled
    ? [activeModel, ...routeDecision.fallbackModels]
    : [activeModel];
  const maxRetries = settings.routing.enabled
    ? Math.max(0, Math.min(4, settings.routing.maxRetries ?? 1))
    : 0;
  const baseRetryDelayMs = Math.max(50, settings.routing.retryDelayMs ?? 300);

  let upstreamRes: Response | null = null;
  let lastError: Error | null = null;
  let usedTargetUrl = initialTargetUrl;
  let finalModel = activeModel;
  let finalProvider = provider;

  outer: for (let mIdx = 0; mIdx < candidateModels.length; mIdx++) {
    const candidateModel = candidateModels[mIdx]!;
    if (mIdx > 0) {
      tags.push(`fallback:${finalModel}->${candidateModel}`);
      activeBody = rewriteRequestBodyModel(activeBody, candidateModel);
      activeBodyBuf = Buffer.from(JSON.stringify(activeBody), 'utf8');
      finalModel = candidateModel;
      if (!urlObj.pathname.startsWith('/proxy/')) {
        finalProvider = inferProviderFromModelName(candidateModel, provider);
      }
    }

    const { targetUrl: candidateUrl } = resolveUpstreamTarget(
      urlObj.pathname,
      urlObj.search,
      headers,
      finalProvider,
      settings,
    );
    usedTargetUrl = candidateUrl;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const attemptRes = await fetch(candidateUrl, {
          method,
          headers: buildForwardHeaders(headers, candidateUrl),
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
          // Consume/discard error body before retry/fallback
          await attemptRes.text().catch(() => '');
          if (hasMoreAttempts) {
            tags.push(`retry:${attempt + 1}`);
            await sleep(baseRetryDelayMs * (attempt + 1));
            continue;
          }
          // Exhausted retries for this model -> move to next fallback candidate
          continue outer;
        }

        break outer;
      } catch (err) {
        lastError = err as Error;
        upstreamRes = null;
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
      endpoint: cleanEndpoint,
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

    persistTraceAndGuardrails(store, bus, trace, settings);

    res.writeHead(502, {
      'content-type': 'application/json',
      'x-glassbox-trace-id': trace.id,
    });
    res.end(JSON.stringify({ error: { message: errMsg, type: 'proxy_error' } }));
    return;
  }

  try {
    const contentType = upstreamRes.headers.get('content-type') || 'application/json';
    const isSse = contentType.includes('text/event-stream');

    const responseHeadersOut: Record<string, string> = {};
    upstreamRes.headers.forEach((value, key) => {
      const lower = key.toLowerCase();
      if (lower === 'content-encoding' || lower === 'transfer-encoding' || lower === 'content-length') {
        return;
      }
      responseHeadersOut[key] = value;
    });
    responseHeadersOut['x-glassbox-trace-id'] = traceId;
    responseHeadersOut['x-glassbox-cache'] = 'MISS';
    if (finalModel !== routeDecision.originalModel) {
      responseHeadersOut['x-glassbox-routed-model'] = finalModel;
    }

    if (isSse && upstreamRes.body) {
      res.writeHead(upstreamRes.status, responseHeadersOut);

      // Emit live streaming trace start event immediately
      const previewInput =
        parsedReq.messages.findLast((m) => m.role === 'user')?.content.slice(0, 120) ||
        parsedReq.systemPrompt.slice(0, 120) ||
        cleanEndpoint;
      bus.emit('trace_start', {
        id: traceId,
        sessionId,
        agentName,
        provider: finalProvider,
        model: finalModel,
        endpoint: cleanEndpoint,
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
      let ttftMs: number | null = null;
      let streamedText = '';
      let lastDeltaEmitMs = 0;

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (ttftMs === null) {
          ttftMs = Math.max(1, Date.now() - startedMs);
        }
        const chunkText = decoder.decode(value, { stream: true });
        sseChunks.push(chunkText);
        res.write(value);

        const delta = extractSseIncrementalText(chunkText);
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
      }
      const tail = decoder.decode();
      if (tail) sseChunks.push(tail);
      res.end();

      const durationMs = Math.max(1, Date.now() - startedMs);
      const rawSse = sseChunks.join('');
      const parsedRes = parseProviderResponse(finalProvider, rawSse, true);

      const status: TraceStatus =
        upstreamRes.status >= 400 || parsedRes.errorMessage ? 'error' : 'ok';

      const trace = finalizeTrace({
        traceId,
        sessionId,
        parentTraceId,
        agentName,
        provider: finalProvider,
        model: parsedRes.model ?? finalModel,
        endpoint: cleanEndpoint,
        method,
        status,
        httpStatus: upstreamRes.status,
        streamed: true,
        cacheHit: false,
        chaosInjected: false,
        startedAt,
        durationMs,
        ttftMs,
        parsedReq,
        parsedRes,
        tags,
        headers,
        requestBody: activeBody,
        responseBody: { streamed: true, chunks: sseChunks.length },
        settings,
      });

      persistTraceAndGuardrails(store, bus, trace, settings);

      if (settings.proxyMode === 'record' && upstreamRes.status < 400) {
        saveCassette(store, {
          cacheKey: cassetteKey,
          provider: finalProvider,
          model: trace.model,
          endpoint: cleanEndpoint,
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

    // Non-streaming response
    const resText = await upstreamRes.text();
    let resJson: unknown = resText;
    if (contentType.includes('json')) {
      try {
        resJson = JSON.parse(resText);
      } catch {
        resJson = { raw: resText };
      }
    }

    const durationMs = Math.max(1, Date.now() - startedMs);
    const parsedRes = parseProviderResponse(finalProvider, resJson, false);
    const status: TraceStatus =
      upstreamRes.status >= 400 || parsedRes.errorMessage ? 'error' : 'ok';

    const trace = finalizeTrace({
      traceId,
      sessionId,
      parentTraceId,
      agentName,
      provider: finalProvider,
      model: parsedRes.model ?? finalModel,
      endpoint: cleanEndpoint,
      method,
      status,
      httpStatus: upstreamRes.status,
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

    persistTraceAndGuardrails(store, bus, trace, settings);

    if (settings.proxyMode === 'record' && upstreamRes.status < 400) {
      saveCassette(store, {
        cacheKey: cassetteKey,
        provider: finalProvider,
        model: trace.model,
        endpoint: cleanEndpoint,
        streamed: false,
        httpStatus: upstreamRes.status,
        responseHeaders: responseHeadersOut,
        responseBody: resJson,
        sseChunks: null,
        inputTokens: trace.inputTokens,
        outputTokens: trace.outputTokens,
      });
    }

    res.writeHead(upstreamRes.status, responseHeadersOut);
    res.end(resText);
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
      endpoint: cleanEndpoint,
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

    persistTraceAndGuardrails(store, bus, trace, settings);

    if (!res.headersSent) {
      res.writeHead(502, {
        'content-type': 'application/json',
        'x-glassbox-trace-id': trace.id,
      });
    }
    res.end(JSON.stringify({ error: { message: errMsg, type: 'proxy_error' } }));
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

  const reqRedacted = redactJson(
    {
      systemPrompt: input.parsedReq.systemPrompt,
      messages: input.parsedReq.messages,
      headers: input.headers,
      requestBody: input.requestBody,
    },
    redactionCfg,
  );

  const resRedacted = redactJson(
    {
      outputText: input.parsedRes.outputText,
      outputThinking: input.parsedRes.outputThinking,
      responseBody: input.responseBody,
      errorMessage: input.parsedRes.errorMessage,
    },
    redactionCfg,
  );

  const redactionCount = reqRedacted.redactionCount + resRedacted.redactionCount;
  const redactedCategories = Array.from(
    new Set([...reqRedacted.categories, ...resRedacted.categories]),
  );

  const estimatedIn =
    estimateTokens(reqRedacted.redacted.systemPrompt) +
    reqRedacted.redacted.messages.reduce((s, m) => s + estimateTokens(m.content) + 4, 0);
  const inputTokens =
    input.parsedRes.inputTokens > 0 ? input.parsedRes.inputTokens : estimatedIn;
  const outputTokens =
    input.parsedRes.outputTokens > 0
      ? input.parsedRes.outputTokens
      : estimateTokens(resRedacted.redacted.outputText);
  const cachedTokens = input.parsedRes.cachedTokens || 0;

  const costUsd = input.cacheHit
    ? 0
    : calculateCost(
        input.model,
        inputTokens,
        outputTokens,
        cachedTokens,
        input.provider,
        input.settings.customPricing,
      );

  const analysis = analyzeContext({
    systemPrompt: reqRedacted.redacted.systemPrompt,
    messages: reqRedacted.redacted.messages,
    tools: input.parsedReq.tools,
    model: input.model,
    provider: input.provider,
    reportedInputTokens: inputTokens,
    costUsd,
    outputText:
      input.status === 'error' || input.status === 'chaos_injected'
        ? undefined
        : resRedacted.redacted.outputText,
    outputToolCallsCount: input.parsedRes.outputToolCalls.length,
    redactionCount,
  });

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
    totalTokens: inputTokens + outputTokens,
    costUsd,
    temperature: input.parsedReq.temperature,
    systemPrompt: reqRedacted.redacted.systemPrompt,
    messages: reqRedacted.redacted.messages,
    tools: input.parsedReq.tools,
    outputText: resRedacted.redacted.outputText,
    outputThinking: resRedacted.redacted.outputThinking,
    outputToolCalls: input.parsedRes.outputToolCalls,
    contextBreakdown: analysis.breakdown,
    warnings: analysis.warnings,
    redactionCount,
    redactedCategories,
    tags: Array.from(new Set(input.tags)),
    starred: false,
    notes: '',
    requestHeaders: reqRedacted.redacted.headers,
    requestBody: reqRedacted.redacted.requestBody,
    responseBody: resRedacted.redacted.responseBody,
    errorMessage: resRedacted.redacted.errorMessage,
  };
}

export function persistTraceAndGuardrails(
  store: GlassboxStore,
  bus: TraceEventBus,
  trace: TraceRecord,
  settings: GlassboxSettings,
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
  bus.emit('trace', trace);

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
      void dispatchAlertWebhook(settings.guardrails.webhookUrl, alert);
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
