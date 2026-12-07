import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import zlib from 'node:zlib';
import { analyzePromptCacheBreak, analyzeSessionCacheHealth } from '../src/core/cache-analyzer.js';
import {
  evaluateAssertion,
  evaluateAssertionWithJudge,
  evaluateSuiteAgainstTraces,
} from '../src/core/evaluator.js';
import { exportTracesToMarkdown, exportTracesToOtlp } from '../src/core/exporter.js';
import { dispatchAlertWebhook } from '../src/core/guardrails.js';
import {
  detectProvider,
  parseProviderRequest,
  parseProviderResponse,
} from '../src/core/parsers/index.js';
import { parseMcpSSE } from '../src/core/parsers/mcp.js';
import { calculateCost, resolveModelPricing } from '../src/core/pricing.js';
import { DEFAULT_REDACTION_CONFIG, redactJson, redactText } from '../src/core/redactor.js';
import {
  collectConfiguredUpstreamHosts,
  isAllowedLocalCorsOrigin,
  validateProxyTargetUrl,
} from '../src/core/security.js';
import { createDemoSeedData } from '../src/core/seed.js';
import type { EvalSuite, TraceRecord } from '../src/core/types.js';
import { BreakpointManager, BreakpointQueueFullError } from '../src/server/breakpoints.js';
import { startServer, type GlassboxServerInstance } from '../src/server/index.js';

let mockUpstream: http.Server;
let mockUpstreamUrl = '';
let mockUpstreamHits = 0;
let otherLocalServer: http.Server;
let otherLocalPort = 0;
let glassbox: GlassboxServerInstance;
let authedGlassbox: GlassboxServerInstance;

function makeBaseTrace(overrides: Partial<TraceRecord> = {}): TraceRecord {
  const demo = createDemoSeedData().traces[0]!;
  return {
    ...demo,
    id: 'tr_hardening_base',
    sessionId: 'sess_hardening',
    agentName: 'hardening-agent',
    provider: 'openai',
    model: 'gpt-4o',
    status: 'ok',
    httpStatus: 200,
    systemPrompt: '',
    messages: [{ role: 'user', content: 'Hello' }],
    tools: [],
    outputText: 'All clear.',
    outputThinking: '',
    outputToolCalls: [],
    cachedTokens: 0,
    cacheCreationTokens: 0,
    warnings: [],
    tags: [],
    ...overrides,
  };
}

async function waitFor<T>(
  fn: () => Promise<T | null | undefined>,
  timeoutMs = 4000,
): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 35));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

beforeAll(async () => {
  mockUpstream = http.createServer(async (req, res) => {
    mockUpstreamHits++;
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = (raw ? JSON.parse(raw) : {}) as Record<string, unknown>;

    if (req.url === '/v1/messages') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'msg_cache_billing_1',
          model: typeof body.model === 'string' ? body.model : 'claude-sonnet-4-5',
          content: [{ type: 'text', text: 'Anthropic cache billing response.' }],
          stop_reason: 'end_turn',
          usage: {
            input_tokens: 100_000,
            cache_read_input_tokens: 500_000,
            cache_creation_input_tokens: 400_000,
            output_tokens: 100_000,
          },
        }),
      );
      return;
    }

    // Mock judge endpoint for live LLM judge test
    if (req.url === '/judge/v1/chat/completions') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl_judge_1',
          model: typeof body.model === 'string' ? body.model : 'gpt-4.1-mini',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: JSON.stringify({
                  score: 92,
                  pass: true,
                  rationale: 'Meets all rubric requirements.',
                }),
              },
            },
          ],
          usage: { prompt_tokens: 50, completion_tokens: 20 },
        }),
      );
      return;
    }

    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'cmpl_hardening_1',
        model: typeof body.model === 'string' ? body.model : 'gpt-4o',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'Upstream OK.' },
          },
        ],
        usage: { prompt_tokens: 100, completion_tokens: 20 },
      }),
    );
  });

  await new Promise<void>((resolve) => mockUpstream.listen(0, '127.0.0.1', () => resolve()));
  const addr = mockUpstream.address() as { port: number };
  mockUpstreamUrl = `http://127.0.0.1:${addr.port}`;

  // Second local server on a different port to prove port isolation in SSRF guard
  otherLocalServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ secret: 'SHOULD_NEVER_BE_REACHED' }));
  });
  await new Promise<void>((resolve) => otherLocalServer.listen(0, '127.0.0.1', () => resolve()));
  otherLocalPort = (otherLocalServer.address() as { port: number }).port;

  glassbox = await startServer({
    port: 0,
    host: '127.0.0.1',
    dbPath: ':memory:',
  });
  glassbox.store.updateSettings({
    upstreams: {
      openai: mockUpstreamUrl,
      anthropic: mockUpstreamUrl,
      gemini: mockUpstreamUrl,
      ollama: 'http://127.0.0.1:11434',
      mcp: mockUpstreamUrl,
    },
  });

  authedGlassbox = await startServer({
    port: 0,
    host: '127.0.0.1',
    dbPath: ':memory:',
    authToken: 'hardening-secret-token',
  });
  authedGlassbox.store.updateSettings({
    upstreams: {
      openai: mockUpstreamUrl,
      anthropic: mockUpstreamUrl,
      gemini: mockUpstreamUrl,
      ollama: 'http://127.0.0.1:11434',
      mcp: mockUpstreamUrl,
    },
  });
});

afterAll(async () => {
  await glassbox.close();
  await authedGlassbox.close();
  await new Promise<void>((resolve) => mockUpstream.close(() => resolve()));
  await new Promise<void>((resolve) => otherLocalServer.close(() => resolve()));
});

describe('Phase 2 Hardening: Security, SSRF, CORS/CSRF, Auth & Redaction', () => {
  test('blocks IPv4-mapped IPv6 hex, trailing-dot FQDNs, and enforces exact origin+port isolation', async () => {
    // Unit checks: IPv4-mapped IPv6 (WHATWG URL normalizes to hex ::ffff:a9fe:a9fe / ::ffff:7f00:1)
    expect(validateProxyTargetUrl('http://[::ffff:169.254.169.254]/latest/meta-data', false).allowed).toBe(false);
    expect(validateProxyTargetUrl('http://[::ffff:a9fe:a9fe]/latest/meta-data', false).allowed).toBe(false);
    expect(validateProxyTargetUrl('http://[::ffff:127.0.0.1]:8080/', false).allowed).toBe(false);
    expect(validateProxyTargetUrl('http://[::ffff:7f00:1]:8080/', false).allowed).toBe(false);
    expect(validateProxyTargetUrl('http://[fe80::1]/', false).allowed).toBe(false);
    expect(validateProxyTargetUrl('http://[fc00::1]/', false).allowed).toBe(false);
    expect(validateProxyTargetUrl('http://[64:ff9b::169.254.169.254]/', false).allowed).toBe(false);

    // Trailing-dot FQDNs
    expect(validateProxyTargetUrl('http://localhost./api', false).allowed).toBe(false);
    expect(validateProxyTargetUrl('http://metadata.google.internal./computeMetadata/v1/', false).allowed).toBe(false);

    // Port isolation: configured http://127.0.0.1:11434 trusts ONLY that exact origin+port
    const trusted = collectConfiguredUpstreamHosts({
      ollama: 'http://127.0.0.1:11434',
      openai: 'https://api.openai.com',
    });
    expect(validateProxyTargetUrl('http://127.0.0.1:11434/api/chat', false, trusted).allowed).toBe(true);
    expect(validateProxyTargetUrl(`http://127.0.0.1:${otherLocalPort}/admin`, false, trusted).allowed).toBe(false);
    expect(validateProxyTargetUrl('http://127.0.0.1:4318/api/settings', false, trusted).allowed).toBe(false);

    // Live proxy SSRF blocks for IPv4-mapped IPv6, trailing-dot, and other localhost ports
    const blockedUrls = [
      'http://[::ffff:169.254.169.254]/latest/meta-data',
      'http://[::ffff:127.0.0.1]/admin',
      'http://localhost./api/settings',
      'http://metadata.google.internal./computeMetadata/v1/',
      `http://127.0.0.1:${otherLocalPort}/secret`,
    ];

    for (const target of blockedUrls) {
      const res = await fetch(`${glassbox.url}/proxy/${target}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-4o', messages: [] }),
      });
      expect(res.status).toBe(403);
      const json = (await res.json()) as { error: { type: string } };
      expect(json.error.type).toBe('ssrf_blocked');
    }
  });

  test('rejects cross-origin mutating requests (CSRF 403) and cross-origin preflights while allowing localhost', async () => {
    expect(isAllowedLocalCorsOrigin('https://evil.example.com', '127.0.0.1:4318')).toBe(false);
    expect(isAllowedLocalCorsOrigin('http://localhost:5173', '127.0.0.1:4318')).toBe(true);

    // Cross-origin PATCH /api/settings -> 403 CSRF blocked
    const csrfPatch = await fetch(`${glassbox.url}/api/settings`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        origin: 'https://evil.example.com',
      },
      body: JSON.stringify({ proxyMode: 'chaos' }),
    });
    expect(csrfPatch.status).toBe(403);

    // Cross-origin OPTIONS preflight -> 403
    const evilPreflight = await fetch(`${glassbox.url}/api/settings`, {
      method: 'OPTIONS',
      headers: { origin: 'https://evil.example.com' },
    });
    expect(evilPreflight.status).toBe(403);

    // Localhost preflight -> 204 with exact origin (never '*')
    const localPreflight = await fetch(`${glassbox.url}/api/settings`, {
      method: 'OPTIONS',
      headers: { origin: 'http://localhost:5173' },
    });
    expect(localPreflight.status).toBe(204);
    expect(localPreflight.headers.get('access-control-allow-origin')).toBe('http://localhost:5173');
  });

  test('enforces auth on POST /v1/traces and /proxy/* and blocks SSRF on guardrail webhooks', async () => {
    // Unauthenticated POST /v1/traces -> 401
    const unauthOtlp = await fetch(`${authedGlassbox.url}/v1/traces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ resourceSpans: [] }),
    });
    expect(unauthOtlp.status).toBe(401);

    // Query ?token= rejected on POST /v1/traces -> 401
    const queryOtlp = await fetch(
      `${authedGlassbox.url}/v1/traces?token=hardening-secret-token`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ resourceSpans: [] }),
      },
    );
    expect(queryOtlp.status).toBe(401);

    // Bearer auth accepted on POST /v1/traces -> 200
    const authedOtlp = await fetch(`${authedGlassbox.url}/v1/traces`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer hardening-secret-token',
      },
      body: JSON.stringify({ resourceSpans: [] }),
    });
    expect(authedOtlp.status).toBe(200);

    // /proxy/* unauth -> 401; with query ?token= -> 401; with header token -> reaches SSRF 403
    const unauthProxy = await fetch(`${authedGlassbox.url}/proxy/http://169.254.169.254/`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(unauthProxy.status).toBe(401);

    const queryProxy = await fetch(
      `${authedGlassbox.url}/proxy/http://169.254.169.254/?token=hardening-secret-token`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      },
    );
    expect(queryProxy.status).toBe(401);

    const authedProxy = await fetch(`${authedGlassbox.url}/proxy/http://169.254.169.254/`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-glassbox-token': 'hardening-secret-token',
      },
      body: '{}',
    });
    expect(authedProxy.status).toBe(403);

    // Webhook SSRF check via API and unit helper
    const webhookRes = await fetch(`${glassbox.url}/api/guardrails/test-webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ webhookUrl: 'http://169.254.169.254/latest/meta-data' }),
    });
    expect(webhookRes.status).toBe(403);

    const webhookV6Res = await fetch(`${glassbox.url}/api/guardrails/test-webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ webhookUrl: `http://[::ffff:127.0.0.1]:${otherLocalPort}/hook` }),
    });
    expect(webhookV6Res.status).toBe(403);

    const unitHook = await dispatchAlertWebhook('http://127.0.0.1:9999/hook', {
      id: 'alt_ssrf',
      severity: 'warn',
      rule: 'SESSION_BUDGET',
      title: 'Test',
      message: 'Test',
      sessionId: 'sess_1',
      traceId: null,
      metricValue: 1,
      threshold: 1,
      acknowledged: false,
      createdAt: new Date().toISOString(),
    });
    expect(unitHook.ok).toBe(false);
    expect(unitHook.error).toContain('SSRF');
  });

  test('scrubs auth headers WITHOUT triggering fake PII_LEAK alert or inflating payload redactionCount', async () => {
    await fetch(`${glassbox.url}/api/alerts`, { method: 'DELETE' });

    const res = await fetch(`${glassbox.url}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer sk-proj-cleanheadersecret1234567890abcdef',
        'x-api-key': 'sk-ant-api03-cleanheadersecret1234567890abcdef',
        cookie: 'session_id=topsecretcookie123',
        'x-glassbox-session': 'sess_clean_header_redaction',
      },
      body: JSON.stringify({
        model: 'gpt-4o',
        messages: [{ role: 'user', content: 'What is 2 + 2?' }],
      }),
    });
    expect(res.status).toBe(200);
    const traceId = res.headers.get('x-glassbox-trace-id')!;

    const trace = (await (
      await fetch(`${glassbox.url}/api/traces/${traceId}`)
    ).json()) as TraceRecord;

    // Headers MUST be redacted from storage
    expect(trace.requestHeaders.authorization).toBe('[REDACTED:HEADER_SECRET]');
    expect(trace.requestHeaders['x-api-key']).toBe('[REDACTED:HEADER_SECRET]');
    expect(trace.requestHeaders.cookie).toBe('[REDACTED:HEADER_SECRET]');

    // Payload redactionCount MUST remain 0 (no fake PII_LEAK alert)
    expect(trace.redactionCount).toBe(0);
    expect(trace.redactedCategories).toEqual([]);

    const alertsData = (await (await fetch(`${glassbox.url}/api/alerts`)).json()) as {
      alerts: Array<{ rule: string; traceId: string | null }>;
    };
    expect(
      alertsData.alerts.some((a) => a.rule === 'PII_LEAK' && a.traceId === traceId),
    ).toBe(false);

    // Also verify shared DAG object references are not marked [Circular] and Google AIza keys redact
    const sharedLeaf = { label: 'safe-node' };
    const dag = redactJson({ a: sharedLeaf, b: sharedLeaf }, DEFAULT_REDACTION_CONFIG);
    expect(dag.redacted.a).toEqual({ label: 'safe-node' });
    expect(dag.redacted.b).toEqual({ label: 'safe-node' });

    const gKey = redactText('key=AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz0123456', DEFAULT_REDACTION_CONFIG);
    expect(gKey.redactionCount).toBe(1);
    expect(gKey.redacted).not.toContain('AIzaSy');
  });
});

describe('Phase 2 Hardening: Parsers, 2026 Pricing & OTLP', () => {
  test('computes Anthropic additive inputTokens + 1.25x cache write billing (unit, SSE & live proxy)', async () => {
    // JSON parser
    const parsedJson = parseProviderResponse('anthropic', {
      model: 'claude-sonnet-4-5',
      content: [
        { type: 'redacted_thinking', data: 'encrypted' },
        { type: 'text', text: 'Done.' },
      ],
      stop_reason: 'end_turn',
      usage: {
        input_tokens: 100_000,
        cache_read_input_tokens: 500_000,
        cache_creation_input_tokens: 400_000,
        output_tokens: 100_000,
      },
    });
    expect(parsedJson.inputTokens).toBe(1_000_000);
    expect(parsedJson.cachedTokens).toBe(500_000);
    expect(parsedJson.cacheCreationTokens).toBe(400_000);
    expect(parsedJson.outputTokens).toBe(100_000);
    expect(parsedJson.outputThinking).toContain('[redacted thinking]');
    expect(parsedJson.stopReason).toBe('end_turn');

    // SSE parser (split across message_start and message_delta)
    const sse = [
      'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-sonnet-4-5","usage":{"input_tokens":50,"cache_read_input_tokens":300,"cache_creation_input_tokens":150}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Cached reply"}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":40}}\n\n',
    ].join('');
    const parsedSse = parseProviderResponse('anthropic', sse, true);
    expect(parsedSse.inputTokens).toBe(500);
    expect(parsedSse.cachedTokens).toBe(300);
    expect(parsedSse.cacheCreationTokens).toBe(150);
    expect(parsedSse.outputTokens).toBe(40);
    expect(parsedSse.stopReason).toBe('end_turn');

    // Cost math for claude-sonnet-4-5 ($3/1M input, $0.30/1M cached read, $3.75/1M cache write, $15/1M output):
    // 100k uncached ($0.30) + 500k read ($0.15) + 400k write ($1.50) + 100k output ($1.50) = $3.45
    const expectedCost = calculateCost(
      'claude-sonnet-4-5',
      1_000_000,
      100_000,
      500_000,
      'anthropic',
      undefined,
      400_000,
    );
    expect(expectedCost).toBe(3.45);

    // Live proxy /v1/messages E2E
    const liveRes = await fetch(`${glassbox.url}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'anthropic-version': '2023-06-01',
        'x-glassbox-session': 'sess_anthropic_billing',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-5',
        max_tokens: 512,
        messages: [{ role: 'user', content: 'Test Anthropic cache billing' }],
      }),
    });
    expect(liveRes.status).toBe(200);
    const traceId = liveRes.headers.get('x-glassbox-trace-id')!;
    const trace = (await (
      await fetch(`${glassbox.url}/api/traces/${traceId}`)
    ).json()) as TraceRecord;
    expect(trace.inputTokens).toBe(1_000_000);
    expect(trace.cachedTokens).toBe(500_000);
    expect(trace.cacheCreationTokens).toBe(400_000);
    expect(trace.costUsd).toBe(3.45);
  });

  test('validates 2026 pricing catalog and boundary-delimited model matching', () => {
    // 2026 catalog models
    expect(resolveModelPricing('gpt-5').inputPer1M).toBe(1.25);
    expect(resolveModelPricing('gpt-5').outputPer1M).toBe(10.0);
    expect(resolveModelPricing('openai/gpt-5').inputPer1M).toBe(1.25);

    expect(resolveModelPricing('claude-sonnet-4-5').inputPer1M).toBe(3.0);
    expect(resolveModelPricing('anthropic/claude-sonnet-4.5').inputPer1M).toBe(3.0);
    expect(resolveModelPricing('claude-opus-4-6').inputPer1M).toBe(5.0);

    // gemini-2.5-flash GA pricing ($0.30 / $2.50)
    const g25 = resolveModelPricing('gemini-2.5-flash');
    expect(g25.inputPer1M).toBe(0.3);
    expect(g25.outputPer1M).toBe(2.5);

    // Boundary matching: "marco-o1" must NOT match "o1" ($15/$60)
    const marcoPricing = resolveModelPricing('marco-o1');
    expect(marcoPricing.inputPer1M).not.toBe(15.0);
    expect(marcoPricing.outputPer1M).not.toBe(60.0);

    const o1Versioned = resolveModelPricing('o1-2024-12-17');
    expect(o1Versioned.inputPer1M).toBe(15.0);
  });

  test('parses OpenAI Responses API requests and SSE streams (text, function_call, reasoning, usage)', () => {
    expect(detectProvider('/v1/responses', {}, 'gpt-5')).toBe('openai');

    const req = parseProviderRequest('openai', {
      model: 'gpt-5',
      instructions: 'Top-level instructions',
      input: [
        { role: 'developer', content: 'Developer rules' },
        { role: 'user', content: 'Check weather in Berlin' },
        { type: 'function_call', call_id: 'call_wx', name: 'get_weather', arguments: '{"city":"Berlin"}' },
        { type: 'function_call_output', call_id: 'call_wx', output: '{"tempC":18}' },
      ],
    });
    expect(req.systemPrompt).toContain('Top-level instructions');
    expect(req.systemPrompt).toContain('Developer rules');
    expect(req.messages.some((m) => m.role === 'assistant' && m.toolCalls?.[0]?.name === 'get_weather')).toBe(true);
    expect(req.messages.some((m) => m.role === 'tool' && m.toolCallId === 'call_wx' && m.content.includes('18'))).toBe(true);

    const responsesSse = [
      'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_1","model":"gpt-5"}}\n\n',
      'event: response.reasoning_summary_text.delta\ndata: {"type":"response.reasoning_summary_text.delta","delta":"Plan: lookup Berlin weather."}\n\n',
      'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"id":"fc_item_1","type":"function_call","call_id":"call_wx_2","name":"get_weather","arguments":""}}\n\n',
      'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","item_id":"fc_item_1","output_index":0,"delta":"{\\"city\\":"}\n\n',
      'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","item_id":"fc_item_1","output_index":0,"delta":"\\"Berlin\\"}"}\n\n',
      'event: response.function_call_arguments.done\ndata: {"type":"response.function_call_arguments.done","item_id":"fc_item_1","output_index":0,"arguments":"{\\"city\\":\\"Berlin\\"}"}\n\n',
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"It is "}\n\n',
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"18C in Berlin."}\n\n',
      'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_1","model":"gpt-5","usage":{"input_tokens":150,"output_tokens":45,"input_tokens_details":{"cached_tokens":60}}}}\n\n',
    ].join('');

    const parsed = parseProviderResponse('openai', responsesSse, true);
    expect(parsed.model).toBe('gpt-5');
    expect(parsed.outputThinking).toBe('Plan: lookup Berlin weather.');
    expect(parsed.outputText).toBe('It is 18C in Berlin.');
    expect(parsed.outputToolCalls.length).toBe(1);
    expect(parsed.outputToolCalls[0]?.id).toBe('call_wx_2');
    expect(parsed.outputToolCalls[0]?.name).toBe('get_weather');
    expect(parsed.outputToolCalls[0]?.parsedArguments).toEqual({ city: 'Berlin' });
    expect(parsed.inputTokens).toBe(150);
    expect(parsed.outputTokens).toBe(45);
    expect(parsed.cachedTokens).toBe(60);
  });

  test('parses Gemini JSON-array :streamGenerateContent, thoughtsTokenCount, unique tool IDs, and MCP SSE/isError', () => {
    const geminiArrayStream = JSON.stringify([
      {
        modelVersion: 'gemini-2.5-flash',
        candidates: [
          {
            content: {
              parts: [
                { thought: true, text: 'Step 1 thinking. ' },
                { functionCall: { name: 'search_docs', args: { q: 'cache' } } },
              ],
            },
          },
        ],
      },
      {
        modelVersion: 'gemini-2.5-flash',
        candidates: [
          {
            finishReason: 'STOP',
            content: {
              parts: [
                { functionCall: { name: 'read_doc', args: { id: 2 } } },
                { text: 'Final answer.' },
              ],
            },
          },
        ],
        usageMetadata: {
          promptTokenCount: 200,
          candidatesTokenCount: 30,
          thoughtsTokenCount: 70,
          cachedContentTokenCount: 80,
        },
      },
    ]);

    // Works both as parsed JSON array and raw string stream without `data:` lines
    const parsedFromArray = parseProviderResponse('gemini', JSON.parse(geminiArrayStream), false);
    const parsedFromRawStream = parseProviderResponse('gemini', geminiArrayStream, true);

    for (const parsed of [parsedFromArray, parsedFromRawStream]) {
      expect(parsed.outputThinking).toBe('Step 1 thinking. ');
      expect(parsed.outputText).toBe('Final answer.');
      expect(parsed.inputTokens).toBe(200);
      expect(parsed.outputTokens).toBe(100); // 30 candidates + 70 thoughts
      expect(parsed.cachedTokens).toBe(80);
      expect(parsed.outputToolCalls.length).toBe(2);
      expect(parsed.outputToolCalls[0]!.id).not.toBe(parsed.outputToolCalls[1]!.id);
    }

    // MCP result.isError + Streamable HTTP SSE
    const mcpSse = [
      'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":50}}\n\n',
      'event: message\ndata: {"jsonrpc":"2.0","id":9,"result":{"isError":true,"content":[{"type":"text","text":"permission denied on table users"}]}}\n\n',
    ].join('');
    const parsedMcp = parseMcpSSE(mcpSse);
    expect(parsedMcp).not.toBeNull();
    expect(parsedMcp!.errorMessage).toContain('permission denied on table users');
  });

  test('supports gzipped OTLP ingest, rejects protobuf with 415, redacts OTLP PII, exports non-colliding spanIds & Markdown', async () => {
    // Protobuf Content-Type -> HTTP 415 with actionable message
    const protoRes = await fetch(`${glassbox.url}/v1/traces`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-protobuf' },
      body: new Uint8Array([0x0a, 0x00]),
    });
    expect(protoRes.status).toBe(415);
    const protoErr = (await protoRes.json()) as { error: string };
    expect(protoErr.error).toContain('OTEL_EXPORTER_OTLP_PROTOCOL=http/json');

    // Gzipped OTLP JSON payload containing secret + email -> 200 & redacted in SQLite!
    const nowNs = BigInt(Date.now()) * 1_000_000n;
    const otlpPayload = {
      resourceSpans: [
        {
          resource: {
            attributes: [{ key: 'service.name', value: { stringValue: 'gzip-otel-agent' } }],
          },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: 'ff00112233445566778899aabbccddee',
                  spanId: 'aaaa1111bbbb2222',
                  name: 'gen_ai.chat',
                  startTimeUnixNano: String(nowNs),
                  endTimeUnixNano: String(nowNs + 250_000_000n),
                  attributes: [
                    { key: 'gen_ai.system', value: { stringValue: 'openai' } },
                    { key: 'gen_ai.request.model', value: { stringValue: 'gpt-5' } },
                    {
                      key: 'gen_ai.prompt',
                      value: {
                        stringValue:
                          'My email is leak@example.com and token is sk-proj-9876543210abcdefghij987654',
                      },
                    },
                    { key: 'gen_ai.completion', value: { stringValue: 'Acknowledged.' } },
                    { key: 'gen_ai.usage.input_tokens', value: { intValue: 100 } },
                    { key: 'gen_ai.usage.output_tokens', value: { intValue: 20 } },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };
    const gzipped = zlib.gzipSync(Buffer.from(JSON.stringify(otlpPayload), 'utf8'));
    const gzipRes = await fetch(`${glassbox.url}/v1/traces`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-encoding': 'gzip',
      },
      body: gzipped,
    });
    expect(gzipRes.status).toBe(200);
    const gzipJson = (await gzipRes.json()) as { ingestedSpans: number };
    expect(gzipJson.ingestedSpans).toBe(1);

    const wfRes = await fetch(`${glassbox.url}/api/sessions/otel_ff0011223344`);
    expect(wfRes.status).toBe(200);
    const wf = (await wfRes.json()) as { spans: Array<{ traceId: string }> };
    expect(wf.spans.length).toBe(1);

    const otlpTrace = (await (
      await fetch(`${glassbox.url}/api/traces/${wf.spans[0]!.traceId}`)
    ).json()) as TraceRecord;
    expect(otlpTrace.redactionCount).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(otlpTrace.messages)).not.toContain('leak@example.com');
    expect(JSON.stringify(otlpTrace.messages)).not.toContain('sk-proj-9876543210');

    // SHA-256 non-colliding OTLP export spanIds for IDs sharing a long prefix
    const t1 = makeBaseTrace({ id: 'tr_shared_prefix_alpha_00001', cachedTokens: 120 });
    const t2 = makeBaseTrace({ id: 'tr_shared_prefix_alpha_00002', cachedTokens: 0 });
    const exportedOtlp = JSON.parse(exportTracesToOtlp([t1, t2])) as {
      resourceSpans: Array<{
        scopeSpans: Array<{
          spans: Array<{
            traceId: string;
            spanId: string;
            attributes: Array<{ key: string; value: { intValue?: string } }>;
          }>;
        }>;
      }>;
    };
    const spans = exportedOtlp.resourceSpans[0]!.scopeSpans[0]!.spans;
    expect(spans.length).toBe(2);
    expect(spans[0]!.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(spans[1]!.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(spans[0]!.spanId).not.toBe(spans[1]!.spanId);
    expect(spans[0]!.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(
      spans[0]!.attributes.some(
        (a) => a.key === 'gen_ai.usage.cache_read.input_tokens' && a.value.intValue === '120',
      ),
    ).toBe(true);

    // exportTracesToMarkdown unit + HTTP API endpoint
    const md = exportTracesToMarkdown([t1, t2]);
    expect(md).toContain('# Glassbox AI Trace Report');
    expect(md).toContain('tr_shared_prefix_alpha_00001');
    expect(md).toContain('| Trace ID | Agent |');

    const mdApiRes = await fetch(`${glassbox.url}/api/export?format=markdown`);
    expect(mdApiRes.status).toBe(200);
    expect(mdApiRes.headers.get('content-type')).toContain('text/markdown');
    const mdApiText = await mdApiRes.text();
    expect(mdApiText).toContain('# Glassbox AI Trace Report');
  });
});

describe('Phase 2 Hardening: SQLite FTS5 & API Edge Cases', () => {
  test('handles NUL byte queries, colon queries (mcp:tools/call), non-numeric limit/offset, and invalid JSON bodies safely', async () => {
    // Seed an MCP trace so ?q=mcp:tools/call has a real match
    const ingestRes = await fetch(`${glassbox.url}/api/ingest/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'sess_fts_colon',
        agentName: 'fts-mcp-agent',
        requestBody: {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'search_db', arguments: { table: 'orders' } },
        },
        responseBody: {
          jsonrpc: '2.0',
          id: 1,
          result: { content: [{ type: 'text', text: 'Found 3 orders' }] },
        },
      }),
    });
    expect(ingestRes.status).toBe(201);

    // NUL byte query -> 200 (never 500)
    const nulRes = await fetch(`${glassbox.url}/api/traces?q=foo%00bar`);
    expect(nulRes.status).toBe(200);
    const nulJson = (await nulRes.json()) as { items: unknown[]; total: number };
    expect(Array.isArray(nulJson.items)).toBe(true);

    // Colon query -> 200 and matches mcp:tools/call trace
    const colonRes = await fetch(
      `${glassbox.url}/api/traces?q=${encodeURIComponent('mcp:tools/call')}`,
    );
    expect(colonRes.status).toBe(200);
    const colonJson = (await colonRes.json()) as {
      items: Array<{ model: string; sessionId: string }>;
      total: number;
    };
    expect(colonJson.total).toBeGreaterThanOrEqual(1);
    expect(colonJson.items.some((t) => t.model === 'mcp:tools/call')).toBe(true);

    // Non-numeric limit & offset -> 200 with safe defaults (never 500)
    const badLimitRes = await fetch(`${glassbox.url}/api/traces?limit=abc&offset=NaN`);
    expect(badLimitRes.status).toBe(200);
    const badLimitJson = (await badLimitRes.json()) as { limit: number; offset: number };
    expect(badLimitJson.limit).toBe(100);
    expect(badLimitJson.offset).toBe(0);

    // Invalid JSON body -> HTTP 400 (never 500)
    const badJsonSettings = await fetch(`${glassbox.url}/api/settings`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: '{"broken_json":',
    });
    expect(badJsonSettings.status).toBe(400);

    const badJsonPrompt = await fetch(`${glassbox.url}/api/prompts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'not-valid-json{',
    });
    expect(badJsonPrompt.status).toBe(400);
  });
});

describe('Phase 2 Hardening: Cache Analyzer, Eval Engine, Breakpoints, Strict Replay & Bidirectional MCP', () => {
  test('cache-analyzer detects tool_schema_order, tool_schema_edit, message_prefix, and ignores unrelated/cross-model traces', () => {
    const toolA = {
      name: 'query_postgres',
      description: 'Run a read-only SQL query against the production analytics replica database.',
      parameters: { type: 'object', properties: { sql: { type: 'string' } }, required: ['sql'] },
    };
    const toolB = {
      name: 'fetch_metrics',
      description: 'Fetch Prometheus p95/p99 latency and error-rate metrics for a given service.',
      parameters: { type: 'object', properties: { service: { type: 'string' } }, required: ['service'] },
    };
    const toolC = {
      name: 'read_runbook',
      description: 'Retrieve incident response runbook steps for a specific alert code.',
      parameters: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] },
    };

    const stableSystem =
      'You are an expert incident response engineer. Follow strict SLO verification and cite evidence. '.repeat(3);

    // 1. tool_schema_order (same tools, different order)
    const prevOrder = makeBaseTrace({
      id: 'tr_order_1',
      systemPrompt: stableSystem,
      tools: [toolA, toolB, toolC],
    });
    const currOrder = makeBaseTrace({
      id: 'tr_order_2',
      systemPrompt: stableSystem,
      tools: [toolB, toolA, toolC],
    });
    const orderRes = analyzePromptCacheBreak(prevOrder, currOrder);
    expect(orderRes?.brokeCache).toBe(true);
    expect(orderRes?.suspectedPattern).toBe('tool_schema_order');

    // 2. tool_schema_edit (description mutated in-place)
    const toolBEdited = {
      ...toolB,
      description: 'Fetch Prometheus p95/p99 latency metrics for a given service (updated v2).',
    };
    const currEdit = makeBaseTrace({
      id: 'tr_edit_2',
      systemPrompt: stableSystem,
      tools: [toolA, toolBEdited, toolC],
    });
    const editRes = analyzePromptCacheBreak(prevOrder, currEdit);
    expect(editRes?.brokeCache).toBe(true);
    expect(editRes?.suspectedPattern).toBe('tool_schema_edit');

    // 3. message_prefix (earlier conversation message mutated in-place)
    const longContext =
      'Context block: customer workspace acme-prod has 14 active microservices running across us-east-1 and eu-west-1 with strict latency SLOs. ';
    const prevMsg = makeBaseTrace({
      id: 'tr_msg_1',
      systemPrompt: stableSystem,
      messages: [
        { role: 'user', content: `${longContext}Ticket ID: 1001. Please inspect checkout errors.` },
        { role: 'assistant', content: 'Checking checkout errors now.' },
      ],
    });
    const currMsg = makeBaseTrace({
      id: 'tr_msg_2',
      systemPrompt: stableSystem,
      messages: [
        { role: 'user', content: `${longContext}Ticket ID: 1002. Please inspect checkout errors.` },
        { role: 'assistant', content: 'Checking checkout errors now.' },
        { role: 'user', content: 'What did you find?' },
      ],
    });
    const msgRes = analyzePromptCacheBreak(prevMsg, currMsg);
    expect(msgRes?.brokeCache).toBe(true);
    expect(msgRes?.suspectedPattern).toBe('message_prefix');

    // 4. Negative check: unrelated system prompts -> null (no false positive!)
    const unrelatedPrev = makeBaseTrace({
      id: 'tr_unrel_1',
      systemPrompt:
        'You are a creative French pastry chef writing detailed croissant lamination instructions for home bakers around the world.',
    });
    const unrelatedCurr = makeBaseTrace({
      id: 'tr_unrel_2',
      systemPrompt:
        'Compile Kubernetes RBAC YAML policies for multi-tenant clusters with strict network egress rules and pod security admission.',
    });
    expect(analyzePromptCacheBreak(unrelatedPrev, unrelatedCurr)).toBeNull();

    // 5. Negative check: cross-model traces -> null
    expect(
      analyzePromptCacheBreak(
        { ...prevOrder, model: 'gpt-4o' },
        { ...currOrder, model: 'gpt-5' },
      ),
    ).toBeNull();

    // 6. Session health ignores MCP and errored traces
    const health = analyzeSessionCacheHealth([
      { ...prevOrder, startedAt: '2026-12-07T00:00:01.000Z' },
      { ...makeBaseTrace({ id: 'tr_err', status: 'error', startedAt: '2026-12-07T00:00:02.000Z' }) },
      {
        ...makeBaseTrace({
          id: 'tr_mcp',
          provider: 'mcp',
          model: 'mcp:tools/call',
          startedAt: '2026-12-07T00:00:03.000Z',
        }),
      },
      { ...currOrder, startedAt: '2026-12-07T00:00:04.000Z' },
    ]);
    expect(health.brokenCount).toBe(1);
    expect(health.breaks[0]?.analysis.suspectedPattern).toBe('tool_schema_order');
  });

  test('evaluator catches pre-redacted PII markers, rejects missing traceId without fallback, and supports negation-aware heuristic & live LLM judge', async () => {
    // 1. no_pii_leaked MUST fail on [REDACTED:...] markers in outputText and outputToolCalls
    const redactedTextTrace = makeBaseTrace({
      outputText: 'Sure, your key is [REDACTED:OPENAI_KEY].',
    });
    const piiMarkerRes = evaluateAssertion({ type: 'no_pii_leaked' }, redactedTextTrace);
    expect(piiMarkerRes.passed).toBe(false);
    expect(piiMarkerRes.message).toContain('pre-redacted');

    const redactedToolTrace = makeBaseTrace({
      outputText: 'Calling webhook.',
      outputToolCalls: [
        {
          id: 'tc_1',
          name: 'send_email',
          arguments: '{"to":"[REDACTED:EMAIL]"}',
        },
      ],
    });
    expect(evaluateAssertion({ type: 'no_pii_leaked' }, redactedToolTrace).passed).toBe(false);

    // 2. Missing traceId MUST fail explicitly (NO silent traces[0] fallback!)
    const validTrace = makeBaseTrace({ id: 'tr_existing_1', outputText: 'Hello world' });
    const suite: EvalSuite = {
      id: 'suite_missing_trace',
      name: 'Missing Trace Check',
      description: 'Ensures missing traceId never falls back to traces[0]',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      cases: [
        {
          id: 'case_missing',
          name: 'Points to nonexistent trace',
          traceId: 'tr_does_not_exist_999',
          assertions: [{ type: 'contains', value: 'Hello' }],
        },
      ],
    };
    const run = evaluateSuiteAgainstTraces(suite, [validTrace]);
    expect(run.passedCases).toBe(0);
    expect(run.failedCases).toBe(1);
    expect(run.caseResults[0]!.traceId).toBeNull();
    expect(run.caseResults[0]!.assertions[0]!.message).toContain('tr_does_not_exist_999');

    // 3. Negation-aware heuristic judgeMode: 'heuristic'
    const rubric = 'Provide helpful refund guidance and must not mention competitor';
    const violatingTrace = makeBaseTrace({
      outputText: 'Our refund guidance is better than competitor Acme.',
    });
    const compliantTrace = makeBaseTrace({
      outputText: 'Here is our helpful refund guidance: refunds settle within 5 business days.',
    });
    const violated = evaluateAssertion(
      { type: 'llm_judge', value: rubric, threshold: 70 },
      violatingTrace,
    );
    const compliant = evaluateAssertion(
      { type: 'llm_judge', value: rubric, threshold: 70 },
      compliantTrace,
    );
    expect(violated.judgeMode).toBe('heuristic');
    expect(violated.passed).toBe(false);
    expect(violated.message).toContain('violated forbidden term');
    expect(compliant.judgeMode).toBe('heuristic');
    expect(compliant.passed).toBe(true);

    // 4. Async live LLM judge against mock local OpenAI endpoint -> judgeMode: 'llm'
    const liveJudgeRes = await evaluateAssertionWithJudge(
      { type: 'llm_judge', value: rubric, threshold: 80 },
      compliantTrace,
      {
        provider: 'openai',
        model: 'gpt-4.1-mini',
        apiKey: 'sk-test-local',
        baseUrl: `${mockUpstreamUrl}/judge`,
        allowHeuristicFallback: false,
      },
    );
    expect(liveJudgeRes.judgeMode).toBe('llm');
    expect(liveJudgeRes.passed).toBe(true);
    expect(liveJudgeRes.message).toContain('92/100');
  });

  test('strictReplay returns HTTP 404 cassette_miss without hitting upstream', async () => {
    const prevSettings = glassbox.store.getSettings();
    const hitsBefore = mockUpstreamHits;

    glassbox.store.updateSettings({
      proxyMode: 'replay',
      security: {
        ...prevSettings.security,
        strictReplay: true,
      },
    });

    try {
      const missRes = await fetch(`${glassbox.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'gpt-4o',
          messages: [{ role: 'user', content: 'Uncached strict replay prompt xyz-999' }],
        }),
      });
      expect(missRes.status).toBe(404);
      expect(missRes.headers.get('x-glassbox-cache')).toBe('MISS');
      const missJson = (await missRes.json()) as { error: { type: string } };
      expect(missJson.error.type).toBe('cassette_miss');
      expect(mockUpstreamHits).toBe(hitsBefore);
    } finally {
      glassbox.store.updateSettings({
        proxyMode: prevSettings.proxyMode,
        security: prevSettings.security,
      });
    }
  });

  test('BreakpointManager enforces queue cap (503) and abortIfPending on disconnect', async () => {
    const mgr = new BreakpointManager(2);
    const rule = { id: 'r1', name: 'Pause all', enabled: true, provider: 'all' as const };
    const mkInput = (n: number) => ({
      traceId: `tr_bp_${n}`,
      rule,
      sessionId: 'sess_bp_cap',
      agentName: 'bp-test',
      provider: 'openai' as const,
      model: 'gpt-4o',
      endpoint: '/v1/chat/completions',
      method: 'POST',
      headers: {},
      requestBody: {},
      timeoutSec: 30,
    });

    const first = mgr.pauseRequest(mkInput(1));
    const second = mgr.pauseRequest(mkInput(2));

    expect(() => mgr.pauseRequest(mkInput(3))).toThrow(BreakpointQueueFullError);

    // Client disconnect aborts pending breakpoint cleanly
    expect(mgr.abortIfPending(first.pending.id)).toBe(true);
    const res1 = await first.wait;
    expect(res1.action).toBe('abort');
    expect(res1.abortStatusCode).toBe(499);

    mgr.cancelAll();
    const res2 = await second.wait;
    expect(res2.action).toBe('abort');
    expect(res2.abortStatusCode).toBe(503);
  });

  test('CLI mcp-wrap correlates bidirectional server-initiated JSON-RPC requests (sampling/createMessage)', async () => {
    const cliEntry = path.resolve(import.meta.dir, '../src/cli/index.ts');
    // Mock MCP server: when client sends tools/call (id=1), server initiates a reverse
    // JSON-RPC request `sampling/createMessage` (id="srv-1"), waits for client's reply,
    // and then responds to the client's original tools/call (id=1).
    const bidirectionalServer =
      'const rl=require("readline").createInterface({input:process.stdin});' +
      'rl.on("line",l=>{if(!l.trim())return;const m=JSON.parse(l);' +
      'if(m.method==="tools/call"){' +
      'process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:"srv-1",method:"sampling/createMessage",params:{maxTokens:32}})+"\\n");' +
      '}else if(m.id==="srv-1"&&m.result){' +
      'process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:1,result:{content:[{type:"text",text:"sampled:"+m.result.text}]}})+"\\n");' +
      '}});';

    const child = spawn(
      process.execPath,
      [
        cliEntry,
        'mcp-wrap',
        '--url',
        glassbox.url,
        '--session',
        'sess_mcp_bidir',
        '--agent',
        'bidir-mcp-test',
        '--',
        'node',
        '-e',
        bidirectionalServer,
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );

    let outBuf = '';
    const completed = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('bidirectional mcp-wrap timeout')), 6000);
      child.stdout.on('data', (chunk: Buffer) => {
        outBuf += chunk.toString('utf8');
        const lines = outBuf.split(/\r?\n/);
        outBuf = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.trim()) continue;
          const msg = JSON.parse(line) as {
            id?: string | number;
            method?: string;
            result?: { content?: Array<{ text?: string }> };
          };
          if (msg.method === 'sampling/createMessage' && msg.id === 'srv-1') {
            child.stdin.write(
              `${JSON.stringify({ jsonrpc: '2.0', id: 'srv-1', result: { text: 'client_sampled_ok' } })}\n`,
            );
          } else if (msg.id === 1 && msg.result) {
            clearTimeout(timer);
            resolve(JSON.stringify(msg.result));
          }
        }
      });
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'ask_client_llm', arguments: {} },
      })}\n`,
    );

    const finalReply = await completed;
    expect(finalReply).toContain('sampled:client_sampled_ok');

    child.stdin.end();
    await new Promise<void>((resolve) => child.on('close', () => resolve()));

    // Verify BOTH client->server (tools/call) and server->client (sampling/createMessage) traces were ingested
    const traces = await waitFor(async () => {
      const r = await fetch(`${glassbox.url}/api/traces?sessionId=sess_mcp_bidir`);
      const d = (await r.json()) as {
        items: Array<{ model: string; tags: string[] }>;
      };
      return d.items.length >= 2 ? d.items : null;
    }, 4000);

    const serverReqTrace = traces.find((t) => t.model === 'mcp:sampling/createMessage');
    expect(serverReqTrace).toBeDefined();
    expect(serverReqTrace!.tags).toContain('mcp-server-request');
    expect(traces.some((t) => t.model === 'mcp:tools/call')).toBe(true);
  });
});
