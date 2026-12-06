import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import http from 'node:http';
import { startServer, type GlassboxServerInstance } from '../src/server/index.js';

let mockUpstream: http.Server;
let mockUpstreamUrl = '';
let glassbox: GlassboxServerInstance;

beforeAll(async () => {
  // 1. Start local mock LLM upstream supporting OpenAI JSON, OpenAI SSE, and Anthropic JSON
  mockUpstream = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<
      string,
      unknown
    >;

    if (req.url === '/v1/messages') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'msg_mock_1',
          model: body.model || 'claude-3-7-sonnet',
          content: [
            { type: 'thinking', thinking: 'Reasoning carefully about token budgets.' },
            { type: 'text', text: 'Anthropic mock response complete.' },
          ],
          usage: { input_tokens: 55, output_tokens: 19 },
        }),
      );
      return;
    }

    if (body.stream === true) {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
      });
      res.write(
        'data: {"id":"cmpl_1","model":"gpt-4o-mini","choices":[{"delta":{"content":"Streamed "}}]}\n\n',
      );
      await new Promise((r) => setTimeout(r, 15));
      res.write(
        'data: {"id":"cmpl_1","model":"gpt-4o-mini","choices":[{"delta":{"content":"hello!"}}],"usage":{"prompt_tokens":30,"completion_tokens":8}}\n\n',
      );
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'cmpl_mock_1',
        model: body.model || 'gpt-4o',
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: 'Hello from upstream! Redact check: done.',
            },
          },
        ],
        usage: { prompt_tokens: 40, completion_tokens: 14 },
      }),
    );
  });

  await new Promise<void>((resolve) => {
    mockUpstream.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = mockUpstream.address() as { port: number };
  mockUpstreamUrl = `http://127.0.0.1:${addr.port}`;

  // 2. Start Glassbox on ephemeral port with in-memory SQLite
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
    },
  });
});

afterAll(async () => {
  await glassbox.close();
  await new Promise<void>((resolve) => mockUpstream.close(() => resolve()));
});

describe('Glassbox Proxy & Studio API End-to-End', () => {
  test('proxies OpenAI JSON, captures trace, and redacts PII/keys', async () => {
    const res = await fetch(`${glassbox.url}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer sk-proj-1234567890abcdefghij123456',
        'x-glassbox-session': 'sess_e2e_1',
        'x-glassbox-agent': 'e2e-agent',
      },
      body: JSON.stringify({
        model: 'gpt-4o',
        messages: [
          {
            role: 'user',
            content: 'Contact me at dev@glassbox.dev using key sk-proj-9999999999abcdefghij123456',
          },
        ],
      }),
    });

    expect(res.status).toBe(200);
    const traceId = res.headers.get('x-glassbox-trace-id')!;
    expect(traceId).toBeTruthy();

    const traceRes = await fetch(`${glassbox.url}/api/traces/${traceId}`);
    expect(traceRes.status).toBe(200);
    const trace = (await traceRes.json()) as {
      outputText: string;
      redactionCount: number;
      messages: Array<{ content: string }>;
      requestHeaders: Record<string, string>;
    };

    expect(trace.outputText).toBe('Hello from upstream! Redact check: done.');
    expect(trace.redactionCount).toBeGreaterThanOrEqual(2);
    expect(trace.messages[0]!.content).not.toContain('dev@glassbox.dev');
    expect(trace.messages[0]!.content).not.toContain('sk-proj-9999999999');
    expect(trace.requestHeaders.authorization).toBe('[REDACTED:HEADER_SECRET]');
  });

  test('proxies OpenAI SSE streaming response with TTFT capture', async () => {
    const res = await fetch(`${glassbox.url}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-glassbox-session': 'sess_e2e_1',
        'x-glassbox-agent': 'e2e-stream-agent',
      },
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        stream: true,
        messages: [{ role: 'user', content: 'Say streamed hello' }],
      }),
    });

    expect(res.status).toBe(200);
    const sseBody = await res.text();
    expect(sseBody).toContain('Streamed ');
    expect(sseBody).toContain('[DONE]');

    const traceId = res.headers.get('x-glassbox-trace-id')!;
    const traceRes = await fetch(`${glassbox.url}/api/traces/${traceId}`);
    const trace = (await traceRes.json()) as {
      streamed: boolean;
      ttftMs: number | null;
      outputText: string;
      totalTokens: number;
    };
    expect(trace.streamed).toBe(true);
    expect(trace.ttftMs).not.toBeNull();
    expect(trace.outputText).toBe('Streamed hello!');
    expect(trace.totalTokens).toBe(38);
  });

  test('proxies Anthropic Messages API and extracts thinking block', async () => {
    const res = await fetch(`${glassbox.url}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'anthropic-version': '2023-06-01',
        'x-glassbox-session': 'sess_e2e_1',
      },
      body: JSON.stringify({
        model: 'claude-3-7-sonnet',
        max_tokens: 256,
        messages: [{ role: 'user', content: 'Think carefully' }],
      }),
    });

    expect(res.status).toBe(200);
    const traceId = res.headers.get('x-glassbox-trace-id')!;
    const trace = (await (await fetch(`${glassbox.url}/api/traces/${traceId}`)).json()) as {
      provider: string;
      outputThinking: string;
      outputText: string;
    };
    expect(trace.provider).toBe('anthropic');
    expect(trace.outputThinking).toContain('Reasoning carefully');
    expect(trace.outputText).toBe('Anthropic mock response complete.');
  });

  test('records cassettes in record mode and serves $0 cache hits in replay mode', async () => {
    await fetch(`${glassbox.url}/api/settings`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ proxyMode: 'record' }),
    });

    const payload = {
      model: 'gpt-4o',
      temperature: 0,
      messages: [{ role: 'user', content: 'Deterministic cache prompt' }],
    };

    const recRes = await fetch(`${glassbox.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    expect(recRes.headers.get('x-glassbox-cache')).toBe('MISS');

    await fetch(`${glassbox.url}/api/settings`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ proxyMode: 'replay' }),
    });

    const hitRes = await fetch(`${glassbox.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    expect(hitRes.status).toBe(200);
    expect(hitRes.headers.get('x-glassbox-cache')).toBe('HIT');

    const hitTraceId = hitRes.headers.get('x-glassbox-trace-id')!;
    const hitTrace = (await (await fetch(`${glassbox.url}/api/traces/${hitTraceId}`)).json()) as {
      cacheHit: boolean;
      costUsd: number;
      status: string;
    };
    expect(hitTrace.cacheHit).toBe(true);
    expect(hitTrace.costUsd).toBe(0);
    expect(hitTrace.status).toBe('cached');
  });

  test('injects 429 fault in chaos mode', async () => {
    await fetch(`${glassbox.url}/api/settings`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        proxyMode: 'chaos',
        chaos: {
          enabled: true,
          failureRate: 1.0,
          statusCodes: [429],
          latencyMs: 10,
          latencyJitterMs: 0,
          corruptStream: false,
        },
      }),
    });

    const res = await fetch(`${glassbox.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-4o',
        messages: [{ role: 'user', content: 'Trigger chaos' }],
      }),
    });

    expect(res.status).toBe(429);
    expect(res.headers.get('x-glassbox-chaos')).toBe('injected');

    // Reset mode back to passthrough
    await fetch(`${glassbox.url}/api/settings`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        proxyMode: 'passthrough',
        chaos: { enabled: false },
      }),
    });
  });

  test('runs Time-Travel Replay diff, Eval Suite API, and serves Studio UI', async () => {
    const seedRes = await fetch(`${glassbox.url}/api/seed`, { method: 'POST' });
    expect(seedRes.status).toBe(200);

    const replayRes = await fetch(`${glassbox.url}/api/replay`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sourceTraceId: 'tr_coder_04',
        model: 'gpt-4.1-mini',
        temperature: 0,
        simulate: true,
      }),
    });
    expect(replayRes.status).toBe(200);
    const diff = (await replayRes.json()) as {
      replayedTrace: { model: string; parentTraceId: string };
      stats: { similarityPct: number };
    };
    expect(diff.replayedTrace.model).toBe('gpt-4.1-mini');
    expect(diff.replayedTrace.parentTraceId).toBe('tr_coder_04');

    const evalRes = await fetch(`${glassbox.url}/api/evals/suites/suite_agent_safety/run`, {
      method: 'POST',
    });
    expect(evalRes.status).toBe(200);
    const evalRun = (await evalRes.json()) as { passedCases: number; totalCases: number };
    expect(evalRun.passedCases).toBe(evalRun.totalCases);

    const uiRes = await fetch(`${glassbox.url}/`);
    expect(uiRes.status).toBe(200);
    const html = await uiRes.text();
    expect(html).toContain('Glassbox');
  });
});
