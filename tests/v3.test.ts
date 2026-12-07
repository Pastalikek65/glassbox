import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { analyzePromptCacheBreak } from '../src/core/cache-analyzer.js';
import { evaluateAssertion } from '../src/core/evaluator.js';
import { calculateCost, setCustomPricingOverrides } from '../src/core/pricing.js';
import { validateProxyTargetUrl } from '../src/core/security.js';
import { GLASSBOX_VERSION } from '../src/core/version.js';
import { startServer, type GlassboxServerInstance } from '../src/server/index.js';

let mockUpstream: http.Server;
let mockUpstreamUrl = '';
let glassbox: GlassboxServerInstance;
let authedGlassbox: GlassboxServerInstance;

const upstreamHits: Array<{
  url: string;
  model?: string;
  userText?: string;
}> = [];

beforeAll(async () => {
  mockUpstream = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = (raw ? JSON.parse(raw) : {}) as Record<string, unknown>;
    const model = typeof body.model === 'string' ? body.model : 'gpt-4o';
    const messages = Array.isArray(body.messages)
      ? (body.messages as Array<{ role?: string; content?: string }>)
      : [];
    const lastUser = messages.findLast((m) => m.role === 'user')?.content || '';

    upstreamHits.push({ url: req.url || '/', model, userText: lastUser });

    // Simulate a flaky primary model returning 429 for failover testing
    if (model === 'flaky-primary') {
      res.writeHead(429, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Rate limit exceeded on flaky-primary' } }));
      return;
    }

    // Simulate live SSE streaming with 2 spaced chunks so throttled trace_delta fires
    if (body.stream === true) {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
      });
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl_stream_1',
          model,
          choices: [{ index: 0, delta: { role: 'assistant', content: 'Streaming chunk 1. ' } }],
        })}\n\n`,
      );
      await new Promise((r) => setTimeout(r, 130));
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl_stream_1',
          model,
          choices: [{ index: 0, delta: { content: 'Streaming chunk 2 complete!' } }],
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: `cmpl_${Date.now()}`,
        model,
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: `Echo(${model}): ${lastUser || 'ok'}`,
            },
          },
        ],
        usage: {
          prompt_tokens: 1200,
          completion_tokens: 180,
          prompt_tokens_details: { cached_tokens: 0 },
        },
      }),
    );
  });

  await new Promise<void>((resolve) => mockUpstream.listen(0, '127.0.0.1', () => resolve()));
  const addr = mockUpstream.address() as { port: number };
  mockUpstreamUrl = `http://127.0.0.1:${addr.port}`;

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
      ollama: mockUpstreamUrl,
      mcp: mockUpstreamUrl,
    },
  });

  authedGlassbox = await startServer({
    port: 0,
    host: '127.0.0.1',
    dbPath: ':memory:',
    authToken: 'secret-v3-token',
  });
  authedGlassbox.store.updateSettings({
    upstreams: {
      openai: mockUpstreamUrl,
      anthropic: mockUpstreamUrl,
      gemini: mockUpstreamUrl,
      ollama: mockUpstreamUrl,
      mcp: mockUpstreamUrl,
    },
    security: {
      allowPrivateUpstreams: false,
      maxBodyBytes: 256, // tight limit to test HTTP 413
      requireAuthToken: true,
    },
  });
});

afterAll(async () => {
  setCustomPricingOverrides({});
  await glassbox.close();
  await authedGlassbox.close();
  await new Promise<void>((resolve) => mockUpstream.close(() => resolve()));
});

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

describe('Glassbox v1.0: Flagship Features E2E', () => {
  test('1. Health, SQLite FTS5 Search, Server-Side Sorting, Pagination, Retention Prune & VACUUM', async () => {
    const healthRes = await fetch(`${glassbox.url}/api/health`);
    const health = (await healthRes.json()) as {
      ok: boolean;
      version: string;
      fts5Enabled: boolean;
      authRequired: boolean;
    };
    expect(health.ok).toBe(true);
    expect(health.version).toBe(GLASSBOX_VERSION);
    expect(health.fts5Enabled).toBe(true);
    expect(health.authRequired).toBe(false);

    // Seed demo data
    const seedRes = await fetch(`${glassbox.url}/api/seed`, { method: 'POST' });
    expect(seedRes.status).toBe(200);

    // FTS5 full-text search
    const searchRes = await fetch(`${glassbox.url}/api/traces?q=database&limit=10`);
    const searchData = (await searchRes.json()) as { items: Array<{ id: string }>; total: number };
    expect(searchData.total).toBeGreaterThan(0);

    // Server-side sorting & pagination
    const page1Res = await fetch(
      `${glassbox.url}/api/traces?sortBy=cost_usd&sortDir=desc&limit=2&offset=0`,
    );
    const page1 = (await page1Res.json()) as {
      items: Array<{ id: string; costUsd: number }>;
      total: number;
      limit: number;
      offset: number;
    };
    expect(page1.items.length).toBe(2);
    expect(page1.total).toBeGreaterThan(2);
    expect(page1.items[0]!.costUsd).toBeGreaterThanOrEqual(page1.items[1]!.costUsd);

    const page2Res = await fetch(
      `${glassbox.url}/api/traces?sortBy=cost_usd&sortDir=desc&limit=2&offset=2`,
    );
    const page2 = (await page2Res.json()) as { items: Array<{ id: string; costUsd: number }> };
    expect(page2.items.length).toBeGreaterThan(0);
    expect(page1.items[1]!.costUsd).toBeGreaterThanOrEqual(page2.items[0]!.costUsd);

    // Star the lowest-ranked trace and prune to maxTraces=1 with keepStarred=true
    const keepId = page2.items[0]!.id;
    await fetch(`${glassbox.url}/api/traces/${keepId}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ starred: true, notes: 'FTS5_UNIQUE_BOOKMARK_NOTE' }),
    });

    // FTS5 immediately indexes updated notes
    const ftsNoteRes = await fetch(`${glassbox.url}/api/traces?q=FTS5_UNIQUE_BOOKMARK_NOTE`);
    const ftsNoteData = (await ftsNoteRes.json()) as { items: Array<{ id: string }> };
    expect(ftsNoteData.items.some((t) => t.id === keepId)).toBe(true);

    // DB Health + Prune + VACUUM
    const dbHealthRes = await fetch(`${glassbox.url}/api/db/health`);
    const dbHealth = (await dbHealthRes.json()) as {
      fts5Enabled: boolean;
      counts: { traces: number };
    };
    expect(dbHealth.fts5Enabled).toBe(true);
    expect(dbHealth.counts.traces).toBeGreaterThan(2);

    const pruneRes = await fetch(`${glassbox.url}/api/db/prune`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ maxTraces: 1, maxAgeDays: 365, keepStarred: true }),
    });
    const pruned = (await pruneRes.json()) as {
      ok: boolean;
      deletedCount: number;
      remainingCount: number;
    };
    expect(pruned.ok).toBe(true);
    expect(pruned.deletedCount).toBeGreaterThan(0);

    // Starred trace survived pruning
    const survivedRes = await fetch(`${glassbox.url}/api/traces/${keepId}`);
    expect(survivedRes.status).toBe(200);

    const vacRes = await fetch(`${glassbox.url}/api/db/vacuum`, { method: 'POST' });
    const vac = (await vacRes.json()) as { ok: boolean };
    expect(vac.ok).toBe(true);
  });

  test('2. Security Hardening: Auth Token Gate (401), SSRF Block (403), Body Limit (413) & Custom Pricing', async () => {
    // Health stays accessible & reports authRequired: true
    const healthRes = await fetch(`${authedGlassbox.url}/api/health`);
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as { authRequired: boolean };
    expect(health.authRequired).toBe(true);

    // Unauthenticated API blocked with 401
    const unauth = await fetch(`${authedGlassbox.url}/api/traces`);
    expect(unauth.status).toBe(401);

    // Wrong token blocked with 401
    const wrong = await fetch(`${authedGlassbox.url}/api/traces`, {
      headers: { authorization: 'Bearer wrong-token' },
    });
    expect(wrong.status).toBe(401);

    // Valid Bearer token succeeds
    const valid = await fetch(`${authedGlassbox.url}/api/traces`, {
      headers: { authorization: 'Bearer secret-v3-token' },
    });
    expect(valid.status).toBe(200);

    // ?token= query param is rejected on general JSON endpoints like /api/traces
    const rejectedQuery = await fetch(`${authedGlassbox.url}/api/traces?token=secret-v3-token`);
    expect(rejectedQuery.status).toBe(401);

    // ?token= query param is allowed ONLY on /api/export and /api/stream
    const validExportQuery = await fetch(
      `${authedGlassbox.url}/api/export?format=jsonl&token=secret-v3-token`,
    );
    expect(validExportQuery.status).toBe(200);

    const sseCtrl = new AbortController();
    const validStreamQuery = await fetch(
      `${authedGlassbox.url}/api/stream?token=secret-v3-token`,
      { signal: sseCtrl.signal },
    );
    expect(validStreamQuery.status).toBe(200);
    expect(validStreamQuery.headers.get('content-type')).toContain('text/event-stream');
    sseCtrl.abort();

    // SSRF Guard unit + live proxy check (cloud metadata IP blocked with 403)
    const ssrfUnit = validateProxyTargetUrl(
      'http://169.254.169.254/latest/meta-data',
      false,
    );
    expect(ssrfUnit.allowed).toBe(false);

    // /proxy/* requires auth token when auth is enabled (401 before SSRF check)
    const unauthProxyRes = await fetch(
      `${authedGlassbox.url}/proxy/http://169.254.169.254/latest/meta-data`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-4o', messages: [] }),
      },
    );
    expect(unauthProxyRes.status).toBe(401);

    // Authenticated /proxy/* hits SSRF guard -> 403 ssrf_blocked
    const ssrfAuthedRes = await fetch(
      `${authedGlassbox.url}/proxy/http://169.254.169.254/latest/meta-data`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-glassbox-token': 'secret-v3-token',
        },
        body: JSON.stringify({ model: 'gpt-4o', messages: [] }),
      },
    );
    expect(ssrfAuthedRes.status).toBe(403);
    const ssrfAuthedJson = (await ssrfAuthedRes.json()) as { error: { type: string } };
    expect(ssrfAuthedJson.error.type).toBe('ssrf_blocked');

    // Unauthenticated glassbox instance also blocks metadata SSRF with 403 ssrf_blocked
    const ssrfUnauthedInstanceRes = await fetch(
      `${glassbox.url}/proxy/http://169.254.169.254/latest/meta-data`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-4o', messages: [] }),
      },
    );
    expect(ssrfUnauthedInstanceRes.status).toBe(403);
    const ssrfJson = (await ssrfUnauthedInstanceRes.json()) as { error: { type: string } };
    expect(ssrfJson.error.type).toBe('ssrf_blocked');

    // Oversized body blocked with HTTP 413 (maxBodyBytes = 256)
    const bigBody = JSON.stringify({
      model: 'gpt-4o',
      messages: [{ role: 'user', content: 'A'.repeat(1000) }],
    });
    const tooLargeRes = await fetch(`${authedGlassbox.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: bigBody,
    });
    expect(tooLargeRes.status).toBe(413);

    // Custom Pricing overrides
    await fetch(`${glassbox.url}/api/settings`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        customPricing: {
          'acme-llm-70b': {
            provider: 'custom',
            inputPer1M: 10,
            outputPer1M: 20,
            cachedInputPer1M: 2,
            contextLimit: 65536,
          },
        },
      }),
    });

    const cost = calculateCost('acme-llm-70b', 1_000_000, 500_000, 0);
    expect(cost).toBe(20); // $10 input + $10 output

    const pricingRes = await fetch(`${glassbox.url}/api/pricing`);
    const pricingData = (await pricingRes.json()) as {
      catalog: Record<string, { inputPer1M: number; outputPer1M: number }>;
      customPricing: Record<string, { inputPer1M: number }>;
    };
    expect(pricingData.catalog['acme-llm-70b']?.inputPer1M).toBe(10);
    expect(pricingData.customPricing['acme-llm-70b']?.inputPer1M).toBe(10);
  });

  test('3. Prompt Cache-Busting Detector flags dynamic timestamp prefix breaks across turns', async () => {
    const sharedPrefix =
      'You are an expert Staff Reliability Engineer helping debug distributed systems. ' +
      'Always follow structured incident response guidelines, verify SLO metrics, and include concrete SQL queries. '.repeat(
        6,
      );

    // Direct unit check
    const baseTrace = glassbox.store.getAllTraces(1)[0]!;
    const unitAnalysis = analyzePromptCacheBreak(
      {
        ...baseTrace,
        id: 'tr_prev_unit',
        provider: 'openai',
        status: 'ok',
        model: 'gpt-4o',
        tools: [],
        messages: [],
        systemPrompt: `${sharedPrefix}\nCurrent timestamp: 2026-12-04T10:00:00Z\nBe concise.`,
      },
      {
        ...baseTrace,
        id: 'tr_curr_unit',
        provider: 'openai',
        status: 'ok',
        model: 'gpt-4o',
        tools: [],
        messages: [],
        systemPrompt: `${sharedPrefix}\nCurrent timestamp: 2026-12-04T10:02:15Z\nBe concise.`,
      },
    );
    expect(unitAnalysis?.brokeCache).toBe(true);
    expect(unitAnalysis?.suspectedPattern).toBe('timestamp');

    // Live proxy multi-turn E2E check
    const sessionId = 'sess_cache_bust_e2e';
    const turn1Res = await fetch(`${glassbox.url}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-glassbox-session': sessionId,
        'x-glassbox-agent': 'sre-agent',
      },
      body: JSON.stringify({
        model: 'gpt-4o',
        messages: [
          {
            role: 'system',
            content: `${sharedPrefix}\nTimestamp: 2026-12-04T10:00:00Z\nOutput JSON only.`,
          },
          { role: 'user', content: 'Check error budget' },
        ],
      }),
    });
    expect(turn1Res.status).toBe(200);

    const turn2Res = await fetch(`${glassbox.url}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-glassbox-session': sessionId,
        'x-glassbox-agent': 'sre-agent',
      },
      body: JSON.stringify({
        model: 'gpt-4o',
        messages: [
          {
            role: 'system',
            content: `${sharedPrefix}\nTimestamp: 2026-12-04T10:04:33Z\nOutput JSON only.`,
          },
          { role: 'user', content: 'Now check p99 latency' },
        ],
      }),
    });
    expect(turn2Res.status).toBe(200);
    const turn2Id = turn2Res.headers.get('x-glassbox-trace-id')!;
    const turn2Trace = (await (
      await fetch(`${glassbox.url}/api/traces/${turn2Id}`)
    ).json()) as {
      warnings: Array<{ code: string; detail: string }>;
    };

    expect(turn2Trace.warnings.some((w) => w.code === 'CACHE_PREFIX_BROKEN')).toBe(true);

    // Session waterfall reports cacheHealth
    const wfRes = await fetch(`${glassbox.url}/api/sessions/${sessionId}`);
    const wf = (await wfRes.json()) as {
      cacheHealth?: { brokenCount: number; totalWastedTokens: number };
    };
    expect(wf.cacheHealth).toBeDefined();
    expect(wf.cacheHealth!.brokenCount).toBeGreaterThanOrEqual(1);
    expect(wf.cacheHealth!.totalWastedTokens).toBeGreaterThan(0);
  });

  test('4. Native OpenTelemetry OTLP/HTTP Receiver (POST /v1/traces) maps gen_ai.* and Vercel AI SDK spans', async () => {
    const nowNs = BigInt(Date.now()) * 1_000_000n;
    const otlpPayload = {
      resourceSpans: [
        {
          resource: {
            attributes: [{ key: 'service.name', value: { stringValue: 'vercel-checkout-agent' } }],
          },
          scopeSpans: [
            {
              scope: { name: 'ai', version: '4.0.0' },
              spans: [
                {
                  traceId: 'a1b2c3d4e5f60718293a4b5c6d7e8f90',
                  spanId: '1111222233334444',
                  name: 'gen_ai.chat',
                  startTimeUnixNano: String(nowNs),
                  endTimeUnixNano: String(nowNs + 450_000_000n),
                  attributes: [
                    { key: 'gen_ai.system', value: { stringValue: 'openai' } },
                    { key: 'gen_ai.request.model', value: { stringValue: 'gpt-4.1-mini' } },
                    { key: 'gen_ai.prompt', value: { stringValue: 'Summarize refund request #42' } },
                    { key: 'gen_ai.completion', value: { stringValue: 'Refund #42 approved.' } },
                    { key: 'gen_ai.usage.input_tokens', value: { intValue: 320 } },
                    { key: 'gen_ai.usage.output_tokens', value: { intValue: 48 } },
                  ],
                },
                {
                  traceId: 'a1b2c3d4e5f60718293a4b5c6d7e8f90',
                  spanId: '5555666677778888',
                  parentSpanId: '1111222233334444',
                  name: 'ai.generateText',
                  startTimeUnixNano: String(nowNs + 500_000_000n),
                  endTimeUnixNano: String(nowNs + 900_000_000n),
                  attributes: [
                    { key: 'ai.model.provider', value: { stringValue: 'anthropic' } },
                    { key: 'ai.model.id', value: { stringValue: 'claude-3-5-sonnet' } },
                    { key: 'ai.prompt', value: { stringValue: 'Draft customer confirmation email' } },
                    { key: 'ai.response.text', value: { stringValue: 'Hi! Your refund is on the way.' } },
                    { key: 'ai.usage.promptTokens', value: { intValue: 210 } },
                    { key: 'ai.usage.completionTokens', value: { intValue: 65 } },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };

    const ingestRes = await fetch(`${glassbox.url}/v1/traces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(otlpPayload),
    });
    expect(ingestRes.status).toBe(200);
    const ingestJson = (await ingestRes.json()) as {
      partialSuccess: Record<string, unknown>;
      ingestedSpans: number;
    };
    expect(ingestJson.partialSuccess).toBeDefined();
    expect(ingestJson.ingestedSpans).toBe(2);

    // Verify session DAG linking via OTel traceId + parentSpanId (`otel_<first 12 hex>`)
    const wfRes = await fetch(`${glassbox.url}/api/sessions/otel_a1b2c3d4e5f6`);
    expect(wfRes.status).toBe(200);
    const wf = (await wfRes.json()) as {
      spans: Array<{ traceId: string; parentTraceId: string | null; model: string }>;
    };
    expect(wf.spans.length).toBe(2);
    const child = wf.spans.find((s) => s.model === 'claude-3-5-sonnet');
    const parent = wf.spans.find((s) => s.model === 'gpt-4.1-mini');
    expect(child?.parentTraceId).toBe(parent?.traceId);
  });

  test('5. Interactive In-Flight Breakpoints: Resume+Mutate, Synthetic Mock, and Abort', async () => {
    // Enable breakpoint rule matching agent "bp-agent"
    await fetch(`${glassbox.url}/api/settings`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        breakpoints: {
          enabled: true,
          timeoutSec: 30,
          rules: [
            {
              id: 'rule_bp_test',
              name: 'Pause bp-agent',
              enabled: true,
              provider: 'all',
              agentContains: 'bp-agent',
            },
          ],
        },
      }),
    });

    // 5a. Resume with mutated prompt & model
    const req1Promise = fetch(`${glassbox.url}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-glassbox-agent': 'bp-agent',
        'x-glassbox-session': 'sess_bp_e2e',
      },
      body: JSON.stringify({
        model: 'gpt-4o',
        messages: [{ role: 'user', content: 'ORIGINAL_PROMPT' }],
      }),
    });

    const pending1 = await waitFor(async () => {
      const r = await fetch(`${glassbox.url}/api/breakpoints/pending`);
      const d = (await r.json()) as { pending: Array<{ id: string; model: string }> };
      return d.pending[0] ?? null;
    });
    expect(pending1.model).toBe('gpt-4o');

    const resolve1 = await fetch(
      `${glassbox.url}/api/breakpoints/pending/${pending1.id}/resolve`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'resume',
          modifiedBody: {
            model: 'gpt-4.1-mini',
            messages: [{ role: 'user', content: 'MUTATED_BY_BREAKPOINT' }],
          },
        }),
      },
    );
    expect(resolve1.status).toBe(200);

    const res1 = await req1Promise;
    expect(res1.status).toBe(200);
    const body1 = (await res1.json()) as {
      model: string;
      choices: Array<{ message: { content: string } }>;
    };
    expect(body1.model).toBe('gpt-4.1-mini');
    expect(body1.choices[0]!.message.content).toContain('MUTATED_BY_BREAKPOINT');

    // 5b. Mock response (never hits upstream)
    const hitsBeforeMock = upstreamHits.length;
    const req2Promise = fetch(`${glassbox.url}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-glassbox-agent': 'bp-agent',
        'x-glassbox-session': 'sess_bp_e2e',
      },
      body: JSON.stringify({
        model: 'gpt-4o',
        messages: [{ role: 'user', content: 'Should be mocked' }],
      }),
    });

    const pending2 = await waitFor(async () => {
      const r = await fetch(`${glassbox.url}/api/breakpoints/pending`);
      const d = (await r.json()) as { pending: Array<{ id: string }> };
      return d.pending[0] ?? null;
    });

    await fetch(`${glassbox.url}/api/breakpoints/pending/${pending2.id}/resolve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'mock',
        mockStatusCode: 200,
        mockBody: {
          id: 'cmpl_mocked_bp',
          model: 'gpt-4o',
          choices: [{ index: 0, message: { role: 'assistant', content: 'SYNTHETIC_MOCK_REPLY' } }],
        },
      }),
    });

    const res2 = await req2Promise;
    expect(res2.status).toBe(200);
    expect(res2.headers.get('x-glassbox-breakpoint')).toBe('mocked');
    const body2 = (await res2.json()) as { choices: Array<{ message: { content: string } }> };
    expect(body2.choices[0]!.message.content).toBe('SYNTHETIC_MOCK_REPLY');
    expect(upstreamHits.length).toBe(hitsBeforeMock);

    // 5c. Abort request
    const req3Promise = fetch(`${glassbox.url}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-glassbox-agent': 'bp-agent',
        'x-glassbox-session': 'sess_bp_e2e',
      },
      body: JSON.stringify({
        model: 'gpt-4o',
        messages: [{ role: 'user', content: 'Should be aborted' }],
      }),
    });

    const pending3 = await waitFor(async () => {
      const r = await fetch(`${glassbox.url}/api/breakpoints/pending`);
      const d = (await r.json()) as { pending: Array<{ id: string }> };
      return d.pending[0] ?? null;
    });

    await fetch(`${glassbox.url}/api/breakpoints/pending/${pending3.id}/resolve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'abort',
        abortStatusCode: 499,
        abortMessage: 'Stopped by developer',
      }),
    });

    const res3 = await req3Promise;
    expect(res3.status).toBe(499);
    expect(res3.headers.get('x-glassbox-breakpoint')).toBe('aborted');

    // Disable breakpoints for subsequent tests
    await fetch(`${glassbox.url}/api/settings`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        breakpoints: { enabled: false, timeoutSec: 120, rules: [] },
      }),
    });
  });

  test('6. Smart Model Routing: Alias rewrite + Automatic Failover Chain on HTTP 429', async () => {
    await fetch(`${glassbox.url}/api/settings`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        routing: {
          enabled: true,
          aliases: { fast: 'gpt-4.1-mini' },
          fallbackChains: { 'flaky-primary': ['healthy-backup'] },
          maxRetries: 1,
          retryDelayMs: 50,
          smartCostRouting: false,
          smartCostThresholdTokens: 1500,
          smartCostTargetModel: 'gpt-4.1-mini',
        },
      }),
    });

    // 6a. Alias rewrite: fast -> gpt-4.1-mini
    const aliasRes = await fetch(`${glassbox.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'fast',
        messages: [{ role: 'user', content: 'Alias test' }],
      }),
    });
    expect(aliasRes.status).toBe(200);
    expect(aliasRes.headers.get('x-glassbox-routed-model')).toBe('gpt-4.1-mini');
    const aliasJson = (await aliasRes.json()) as { model: string };
    expect(aliasJson.model).toBe('gpt-4.1-mini');

    // 6b. Failover: flaky-primary (429) -> healthy-backup (200)
    const failRes = await fetch(`${glassbox.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'flaky-primary',
        messages: [{ role: 'user', content: 'Failover test' }],
      }),
    });
    expect(failRes.status).toBe(200);
    expect(failRes.headers.get('x-glassbox-routed-model')).toBe('healthy-backup');
    const failTraceId = failRes.headers.get('x-glassbox-trace-id')!;
    const failTrace = (await (
      await fetch(`${glassbox.url}/api/traces/${failTraceId}`)
    ).json()) as { model: string; tags: string[] };
    expect(failTrace.model).toBe('healthy-backup');
    expect(failTrace.tags.some((t) => t.startsWith('fallback:'))).toBe(true);
  });

  test('7. Live SSE Streaming emits trace_start + trace_delta + final trace over /api/stream', async () => {
    const sseController = new AbortController();
    const observedEvents: string[] = [];

    const streamListener = (async () => {
      const res = await fetch(`${glassbox.url}/api/stream`, {
        signal: sseController.signal,
      });
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const lines = buf.split('\n');
          buf = lines.pop() ?? '';
          for (const line of lines) {
            if (line.startsWith('event:')) {
              observedEvents.push(line.slice(6).trim());
            }
          }
          if (observedEvents.includes('trace') && observedEvents.includes('trace_start')) {
            sseController.abort();
            break;
          }
        }
      } catch {
        // aborted intentionally
      }
    })();

    // Give /api/stream a moment to register
    await new Promise((r) => setTimeout(r, 60));

    const proxyStreamRes = await fetch(`${glassbox.url}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-glassbox-agent': 'stream-agent',
      },
      body: JSON.stringify({
        model: 'gpt-4o',
        stream: true,
        messages: [{ role: 'user', content: 'Stream me tokens!' }],
      }),
    });
    expect(proxyStreamRes.status).toBe(200);
    const fullSse = await proxyStreamRes.text();
    expect(fullSse).toContain('Streaming chunk 1.');
    expect(fullSse).toContain('Streaming chunk 2 complete!');

    await Promise.race([streamListener, new Promise((r) => setTimeout(r, 1500))]);
    sseController.abort();

    expect(observedEvents).toContain('trace_start');
    expect(observedEvents).toContain('trace');
  });

  test('8. Eval Matrix Arena (POST /api/evals/matrix) & llm_judge Rubric Assertion', async () => {
    // Unit check for llm_judge rubric scorer
    const sampleTrace = glassbox.store.getAllTraces(1)[0]!;
    const judgePass = evaluateAssertion(
      {
        type: 'llm_judge',
        value: 'Must mention refund approval and stay concise',
        threshold: 60,
      },
      { ...sampleTrace, outputText: 'Your refund approval has been processed cleanly and promptly.' },
    );
    expect(judgePass.passed).toBe(true);
    expect(judgePass.message).toContain('Judge score');

    // Create Eval Suite & run Matrix Arena across 2 targets
    const createRes = await fetch(`${glassbox.url}/api/evals/suites`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'v3 Matrix Benchmark',
        description: 'Compare two models side by side',
        cases: [
          {
            id: 'c_matrix_1',
            name: 'Refund summary check',
            inputPrompt: 'Explain the refund approval concisely.',
            assertions: [
              { type: 'no_pii_leaked' },
              {
                type: 'llm_judge',
                value: 'Must be concise and address the prompt cleanly',
                threshold: 45,
              },
            ],
          },
        ],
      }),
    });
    expect(createRes.status).toBe(201);
    const suite = (await createRes.json()) as { id: string };

    const matrixRes = await fetch(`${glassbox.url}/api/evals/matrix`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        suiteId: suite.id,
        simulate: true,
        targets: [
          { label: 'GPT-4o Baseline', model: 'gpt-4o', temperature: 0.2 },
          { label: 'GPT-4.1 Mini Fast', model: 'gpt-4.1-mini', temperature: 0.1 },
        ],
      }),
    });
    expect(matrixRes.status).toBe(200);
    const matrix = (await matrixRes.json()) as {
      suiteId: string;
      targets: Array<{ label: string; model: string; passRatePct: number }>;
      cells: Array<{ targetLabel: string; caseId: string; passed: boolean }>;
    };
    expect(matrix.suiteId).toBe(suite.id);
    expect(matrix.targets.length).toBe(2);
    expect(matrix.cells.length).toBe(2);
    expect(matrix.targets[0]!.passRatePct).toBe(100);
  });

  test('9. CLI mcp-wrap transparently relays stdio JSON-RPC 2.0 and ingests trace to Glassbox', async () => {
    const cliEntry = path.resolve(import.meta.dir, '../src/cli/index.ts');
    const inlineMcpServer =
      'const rl=require("readline").createInterface({input:process.stdin});' +
      'rl.on("line",l=>{if(!l.trim())return;const m=JSON.parse(l);' +
      'process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:m.id,result:{content:[{type:"text",text:"mcp_stdio_pong"}]}})+"\\n");});';

    const child = spawn(
      process.execPath,
      [
        cliEntry,
        'mcp-wrap',
        '--url',
        glassbox.url,
        '--session',
        'sess_mcp_stdio_e2e',
        '--agent',
        'stdio-mcp-test',
        '--',
        'node',
        '-e',
        inlineMcpServer,
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );

    let stdoutBuf = '';
    const gotReply = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('mcp-wrap stdout timeout')), 5000);
      child.stdout.on('data', (chunk: Buffer) => {
        stdoutBuf += chunk.toString('utf8');
        if (stdoutBuf.includes('mcp_stdio_pong')) {
          clearTimeout(timer);
          resolve(stdoutBuf);
        }
      });
      child.on('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
    });

    const rpcReq = JSON.stringify({
      jsonrpc: '2.0',
      id: 42,
      method: 'tools/call',
      params: { name: 'echo_ping', arguments: { hello: 'glassbox' } },
    });
    child.stdin.write(`${rpcReq}\n`);

    const replyLine = await gotReply;
    expect(replyLine).toContain('"id":42');
    expect(replyLine).toContain('mcp_stdio_pong');

    child.stdin.end();
    await new Promise<void>((resolve) => child.on('close', () => resolve()));

    // Verify Glassbox ingested the stdio MCP trace via /api/ingest/mcp
    const ingested = await waitFor(async () => {
      const r = await fetch(`${glassbox.url}/api/traces?sessionId=sess_mcp_stdio_e2e`);
      const d = (await r.json()) as {
        items: Array<{ id: string; provider: string; model: string; tags: string[] }>;
      };
      return d.items[0] ?? null;
    }, 3000);

    expect(ingested.provider).toBe('mcp');
    expect(ingested.model).toBe('mcp:tools/call');
    expect(ingested.tags).toContain('mcp-stdio');
  });

  test('10. CLI wrap attaches to running Glassbox, injects provider & OTLP env vars, and captures traffic', async () => {
    const cliEntry = path.resolve(import.meta.dir, '../src/cli/index.ts');
    const parsedUrl = new URL(glassbox.url);
    const wrappedScript =
      'const base=process.env.OPENAI_BASE_URL;' +
      'const otel=process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;' +
      'if(!base||!otel){process.exit(2);}' +
      'fetch(base+"/chat/completions",{method:"POST",headers:{"content-type":"application/json","x-glassbox-session":process.env.GLASSBOX_SESSION_ID,"x-glassbox-agent":process.env.GLASSBOX_AGENT},body:JSON.stringify({model:"gpt-4o",messages:[{role:"user",content:"wrapped_cli_ping"}]})})' +
      '.then(r=>r.json()).then(d=>{console.log(JSON.stringify({base,otel,reply:d.choices[0].message.content}));});';

    const child = spawn(
      process.execPath,
      [
        cliEntry,
        'wrap',
        '--port',
        parsedUrl.port,
        '--host',
        parsedUrl.hostname,
        '--session',
        'sess_wrap_e2e',
        '--agent',
        'wrapped-node-script',
        '--',
        'node',
        '-e',
        wrappedScript,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c: Buffer) => {
      stdout += c.toString('utf8');
    });
    child.stderr.on('data', (c: Buffer) => {
      stderr += c.toString('utf8');
    });

    const exitCode = await new Promise<number>((resolve) => {
      child.on('close', (code) => resolve(code ?? 1));
    });

    expect(exitCode).toBe(0);
    expect(stdout).toContain(`${glassbox.url}/v1`);
    expect(stdout).toContain(`${glassbox.url}/v1/traces`);
    expect(stdout).toContain('wrapped_cli_ping');
    expect(stderr).toContain('(attached)');

    const traceRes = await fetch(`${glassbox.url}/api/traces?sessionId=sess_wrap_e2e`);
    const traceData = (await traceRes.json()) as {
      items: Array<{ agentName: string; previewInput: string }>;
    };
    expect(traceData.items.length).toBeGreaterThanOrEqual(1);
    expect(traceData.items[0]!.agentName).toBe('wrapped-node-script');
  });
});
