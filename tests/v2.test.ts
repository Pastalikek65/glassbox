import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import http from 'node:http';
import {
  DEFAULT_GUARDRAIL_CONFIG,
  evaluatePostTraceGuardrails,
  evaluatePreRequestGuardrail,
} from '../src/core/guardrails.js';
import {
  detectProvider,
  parseProviderRequest,
  parseProviderResponse,
} from '../src/core/parsers/index.js';
import { createDemoSeedData } from '../src/core/seed.js';
import { startServer, type GlassboxServerInstance } from '../src/server/index.js';

let mockUpstream: http.Server;
let mockUpstreamUrl = '';
let glassbox: GlassboxServerInstance;

beforeAll(async () => {
  mockUpstream = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<
      string,
      unknown
    >;

    if (req.url?.startsWith('/mcp')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id ?? 1,
          result: {
            content: [{ type: 'text', text: '{"rows":[{"tier":"pro","count":99}]}' }],
          },
        }),
      );
      return;
    }

    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'cmpl_v2_1',
        model: body.model || 'gpt-4o',
        choices: [{ index: 0, message: { role: 'assistant', content: 'Guardrail test OK' } }],
        usage: { prompt_tokens: 50000, completion_tokens: 20000 },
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
});

afterAll(async () => {
  await glassbox.close();
  await new Promise<void>((resolve) => mockUpstream.close(() => resolve()));
});

describe('Glassbox v2: MCP, Guardrails, Prompt Library & Trace Metadata', () => {
  test('parses and proxies MCP JSON-RPC 2.0 requests on /mcp', async () => {
    const reqBody = {
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'postgres_query', arguments: { sql: 'SELECT 1;' } },
    };

    expect(detectProvider('/mcp', {}, undefined, undefined, reqBody)).toBe('mcp');
    const parsedReq = parseProviderRequest('mcp', reqBody);
    expect(parsedReq.model).toBe('mcp:tools/call');

    const res = await fetch(`${glassbox.url}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-glassbox-session': 'sess_mcp_e2e',
        'x-glassbox-agent': 'mcp-e2e-client',
      },
      body: JSON.stringify(reqBody),
    });

    expect(res.status).toBe(200);
    const traceId = res.headers.get('x-glassbox-trace-id')!;
    const traceRes = await fetch(`${glassbox.url}/api/traces/${traceId}`);
    const trace = (await traceRes.json()) as {
      provider: string;
      model: string;
      outputText: string;
      costUsd: number;
    };

    expect(trace.provider).toBe('mcp');
    expect(trace.model).toBe('mcp:tools/call');
    expect(trace.outputText).toContain('rows');
    expect(trace.costUsd).toBe(0);

    const parsedRes = parseProviderResponse('mcp', {
      jsonrpc: '2.0',
      id: 7,
      result: { tools: [{ name: 'a' }, { name: 'b' }] },
    });
    expect(parsedRes.outputText).toContain('Discovered 2 MCP tool(s)');
  });

  test('supports starring, notes, tags via PATCH /api/traces/:id and starredOnly filter', async () => {
    await fetch(`${glassbox.url}/api/seed`, { method: 'POST' });

    const patchRes = await fetch(`${glassbox.url}/api/traces/tr_coder_01`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        starred: true,
        notes: 'Verified auth fix starting trace.',
        tags: ['coding-agent', 'golden'],
      }),
    });
    expect(patchRes.status).toBe(200);
    const updated = (await patchRes.json()) as {
      starred: boolean;
      notes: string;
      tags: string[];
    };
    expect(updated.starred).toBe(true);
    expect(updated.notes).toBe('Verified auth fix starting trace.');
    expect(updated.tags).toContain('golden');

    const starredList = (await (
      await fetch(`${glassbox.url}/api/traces?starredOnly=true`)
    ).json()) as { items: Array<{ starred: boolean }> };
    expect(starredList.items.length).toBeGreaterThanOrEqual(3);
    expect(starredList.items.every((t) => t.starred)).toBe(true);
  });

  test('triggers post-trace guardrail alerts and enforces HTTP 402 circuit breaker', async () => {
    const preBlocked = evaluatePreRequestGuardrail(
      { ...DEFAULT_GUARDRAIL_CONFIG, blockOnBudgetExceeded: true, maxSessionCostUsd: 0.1 },
      0.15,
      0.15,
    );
    expect(preBlocked.blocked).toBe(true);
    expect(preBlocked.rule).toBe('SESSION_BUDGET');

    const demo = createDemoSeedData();
    const loopTrace = demo.traces.find((t) => t.id === 'tr_research_02')!;
    const postAlerts = evaluatePostTraceGuardrails(
      DEFAULT_GUARDRAIL_CONFIG,
      loopTrace,
      0.05,
      0.05,
    );
    expect(postAlerts.some((a) => a.rule === 'TOOL_LOOP')).toBe(true);

    // Enable tight session cap ($0.05) + HTTP 402 Circuit Breaker via API
    await fetch(`${glassbox.url}/api/settings`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        guardrails: {
          ...DEFAULT_GUARDRAIL_CONFIG,
          enabled: true,
          maxSessionCostUsd: 0.05,
          blockOnBudgetExceeded: true,
        },
      }),
    });

    // First call costs ~$0.325 (50k in + 20k out on gpt-4o) -> passes and emits SESSION_BUDGET alert
    const first = await fetch(`${glassbox.url}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-glassbox-session': 'sess_budget_cb',
      },
      body: JSON.stringify({
        model: 'gpt-4o',
        messages: [{ role: 'user', content: 'Call 1' }],
      }),
    });
    expect(first.status).toBe(200);

    // Second call on same session exceeds $0.05 -> blocked with HTTP 402
    const second = await fetch(`${glassbox.url}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-glassbox-session': 'sess_budget_cb',
      },
      body: JSON.stringify({
        model: 'gpt-4o',
        messages: [{ role: 'user', content: 'Call 2 should be blocked' }],
      }),
    });
    expect(second.status).toBe(402);
    expect(second.headers.get('x-glassbox-guardrail')).toBe('blocked');

    const alertsRes = (await (await fetch(`${glassbox.url}/api/alerts`)).json()) as {
      alerts: Array<{ rule: string }>;
      unreadCount: number;
    };
    expect(alertsRes.alerts.some((a) => a.rule === 'SESSION_BUDGET')).toBe(true);

    // Reset guardrails
    await fetch(`${glassbox.url}/api/settings`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ guardrails: DEFAULT_GUARDRAIL_CONFIG }),
    });
  });

  test('manages versioned Prompt Library templates and computes version diffs', async () => {
    const createRes = await fetch(`${glassbox.url}/api/prompts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'SQL Safety Guard',
        description: 'Ensures read-only SQL queries',
        tags: ['sql', 'safety'],
        content: 'Only emit SELECT queries for {{table}}.',
        model: 'gpt-4.1',
        temperature: 0,
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { id: string; currentVersion: number };
    expect(created.currentVersion).toBe(1);

    const verRes = await fetch(`${glassbox.url}/api/prompts/${created.id}/versions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        content: 'Only emit SELECT queries for {{table}}.\nNever use DELETE or DROP.',
        commitMessage: 'Forbid destructive statements',
      }),
    });
    expect(verRes.status).toBe(200);
    const updated = (await verRes.json()) as { currentVersion: number; versions: unknown[] };
    expect(updated.currentVersion).toBe(2);
    expect(updated.versions.length).toBe(2);

    const diffRes = await fetch(`${glassbox.url}/api/prompts/${created.id}/diff?from=1&to=2`);
    expect(diffRes.status).toBe(200);
    const diff = (await diffRes.json()) as { addedLines: number; fromVersion: number; toVersion: number };
    expect(diff.fromVersion).toBe(1);
    expect(diff.toVersion).toBe(2);
    expect(diff.addedLines).toBe(1);
  });
});
