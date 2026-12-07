import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { lintAnthropicCacheControl } from '../src/core/cache-analyzer.js';
import { exportTracesToHar } from '../src/core/exporter.js';
import { dispatchAlertWebhook } from '../src/core/guardrails.js';
import {
  detectProvider,
  parseBedrockRequest,
  parseBedrockResponse,
  parseBedrockSSE,
  parseProviderRequest,
} from '../src/core/parsers/index.js';
import { calculateCost, resolveModelPricing } from '../src/core/pricing.js';
import type { GuardrailAlert, TraceRecord } from '../src/core/types.js';
import { GLASSBOX_VERSION } from '../src/core/version.js';
import { GlassboxStore } from '../src/db/store.js';
import { BreakpointManager } from '../src/server/breakpoints.js';
import { startServer, type GlassboxServerInstance } from '../src/server/index.js';
import { isProxyPath } from '../src/server/proxy.js';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const CLI_TS = path.join(REPO_ROOT, 'src', 'cli', 'index.ts');

let tmpDir = '';
let mockUpstream: http.Server;
let mockUpstreamUrl = '';
let webhookReceiver: http.Server;
let webhookReceiverUrl = '';
let glassbox: GlassboxServerInstance;

interface RecordedUpstreamHit {
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown>;
}

const upstreamHits: RecordedUpstreamHit[] = [];
const webhookHits: Array<{ event?: string; alert?: GuardrailAlert }> = [];

async function waitFor<T>(
  fn: () => Promise<T | null | undefined>,
  timeoutMs = 4000,
): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

function runCli(args: string[]): { status: number; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [CLI_TS, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 15_000,
  });
  return {
    status: result.status ?? -1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glassbox-v11-'));

  mockUpstream = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body: Record<string, unknown> = {};
    if (raw.trim()) {
      try {
        body = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        body = {};
      }
    }

    const reqUrl = req.url || '/';
    upstreamHits.push({ url: reqUrl, headers: req.headers, body });

    // Azure OpenAI deployment route
    if (reqUrl.startsWith('/openai/deployments/')) {
      const messages = Array.isArray(body.messages)
        ? (body.messages as Array<{ role?: string; content?: string }>)
        : [];
      const lastUser = messages.findLast((m) => m.role === 'user')?.content || 'ping';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl_azure_v11',
          // Intentionally omit `model` in response so trace model proves deployment extraction
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: `Azure reply: ${lastUser}`,
              },
              finish_reason: 'stop',
            },
          ],
          usage: {
            prompt_tokens: 240,
            completion_tokens: 45,
          },
        }),
      );
      return;
    }

    // AWS Bedrock Converse route
    if (/^\/model\/[^/]+\/converse$/i.test(reqUrl)) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          output: {
            message: {
              role: 'assistant',
              content: [
                {
                  reasoningContent: {
                    reasoningText: {
                      text: 'Check cluster latency before invoking the metrics tool.',
                    },
                  },
                },
                {
                  text: 'Inspecting us-east-1 production metrics now.',
                },
                {
                  toolUse: {
                    toolUseId: 'tooluse_bedrock_01',
                    name: 'query_cloudwatch',
                    input: { metric: 'LatencyP99', region: 'us-east-1' },
                  },
                },
              ],
            },
          },
          stopReason: 'tool_use',
          usage: {
            inputTokens: 100_000,
            cacheReadInputTokens: 500_000,
            cacheWriteInputTokens: 400_000,
            outputTokens: 100_000,
          },
        }),
      );
      return;
    }

    // Anthropic Messages route
    if (reqUrl.startsWith('/v1/messages')) {
      const model = typeof body.model === 'string' ? body.model : 'claude-sonnet-4-5';
      const reportedInput =
        typeof body.metadata === 'object' &&
        body.metadata !== null &&
        typeof (body.metadata as Record<string, unknown>).test_input_tokens === 'number'
          ? Number((body.metadata as Record<string, unknown>).test_input_tokens)
          : 2048;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: `msg_v11_${Date.now()}`,
          type: 'message',
          role: 'assistant',
          model,
          content: [{ type: 'text', text: 'Anthropic lint E2E response.' }],
          stop_reason: 'end_turn',
          usage: {
            input_tokens: reportedInput,
            output_tokens: 40,
          },
        }),
      );
      return;
    }

    // Default OpenAI Chat Completions route
    const model = typeof body.model === 'string' ? body.model : 'gpt-4o';
    const messages = Array.isArray(body.messages)
      ? (body.messages as Array<{ role?: string; content?: string }>)
      : [];
    const lastUser = messages.findLast((m) => m.role === 'user')?.content || 'ok';

    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: `cmpl_v11_${Date.now()}`,
        model,
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: `Upstream(${model}): ${lastUser}`,
            },
            finish_reason: 'stop',
          },
        ],
        usage: {
          prompt_tokens: 150,
          completion_tokens: 30,
        },
      }),
    );
  });

  await new Promise<void>((resolve) => mockUpstream.listen(0, '127.0.0.1', () => resolve()));
  const upAddr = mockUpstream.address() as { port: number };
  mockUpstreamUrl = `http://127.0.0.1:${upAddr.port}`;

  webhookReceiver = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    try {
      webhookHits.push(JSON.parse(raw) as { event?: string; alert?: GuardrailAlert });
    } catch {
      webhookHits.push({});
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ received: true }));
  });

  await new Promise<void>((resolve) => webhookReceiver.listen(0, '127.0.0.1', () => resolve()));
  const whAddr = webhookReceiver.address() as { port: number };
  webhookReceiverUrl = `http://127.0.0.1:${whAddr.port}/webhook`;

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
      azure: mockUpstreamUrl,
      bedrock: mockUpstreamUrl,
    },
  });
});

afterAll(async () => {
  await glassbox.close();
  await new Promise<void>((resolve) => mockUpstream.close(() => resolve()));
  await new Promise<void>((resolve) => webhookReceiver.close(() => resolve()));
  if (tmpDir) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

describe('Glassbox v1.1 Phase 3: Comprehensive Verification Suite', () => {
  test('1. Response-Side In-Flight Breakpoints: phase matching, edit body+status, mock, abort 499, resume & both', async () => {
    // 1a. Unit phase matching checks
    const mgr = new BreakpointManager();
    const baseCtx = {
      provider: 'openai' as const,
      model: 'gpt-4o',
      agentName: 'phase-agent',
      tools: [],
    };
    const reqOnlyCfg = {
      enabled: true,
      timeoutSec: 30,
      rules: [
        {
          id: 'r_req',
          name: 'Request only',
          enabled: true,
          phase: 'request' as const,
          provider: 'all' as const,
        },
      ],
    };
    expect(mgr.matchRule(reqOnlyCfg, { ...baseCtx, phase: 'request' })?.id).toBe('r_req');
    expect(mgr.matchRule(reqOnlyCfg, { ...baseCtx, phase: 'response' })).toBeNull();

    // Legacy rule without explicit phase defaults to request-only
    const legacyCfg = {
      enabled: true,
      timeoutSec: 30,
      rules: [{ id: 'r_legacy', name: 'Legacy', enabled: true, provider: 'all' as const }],
    };
    expect(mgr.matchRule(legacyCfg, { ...baseCtx, phase: 'request' })?.id).toBe('r_legacy');
    expect(mgr.matchRule(legacyCfg, { ...baseCtx, phase: 'response' })).toBeNull();

    const resOnlyCfg = {
      enabled: true,
      timeoutSec: 30,
      rules: [
        {
          id: 'r_res',
          name: 'Response only',
          enabled: true,
          phase: 'response' as const,
          provider: 'all' as const,
        },
      ],
    };
    expect(mgr.matchRule(resOnlyCfg, { ...baseCtx, phase: 'request' })).toBeNull();
    expect(mgr.matchRule(resOnlyCfg, { ...baseCtx, phase: 'response' })?.id).toBe('r_res');

    const bothCfg = {
      enabled: true,
      timeoutSec: 30,
      rules: [
        {
          id: 'r_both',
          name: 'Both phases',
          enabled: true,
          phase: 'both' as const,
          provider: 'all' as const,
        },
      ],
    };
    expect(mgr.matchRule(bothCfg, { ...baseCtx, phase: 'request' })?.id).toBe('r_both');
    expect(mgr.matchRule(bothCfg, { ...baseCtx, phase: 'response' })?.id).toBe('r_both');

    // 1b. Live check: request-only rule pauses request, does NOT pause response after resume
    await fetch(`${glassbox.url}/api/settings`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        breakpoints: {
          enabled: true,
          timeoutSec: 30,
          rules: [
            {
              id: 'rule_req_only',
              name: 'Req only live',
              enabled: true,
              phase: 'request',
              provider: 'openai',
              agentContains: 'bp-req-only',
            },
          ],
        },
      }),
    });

    const reqOnlyPromise = fetch(`${glassbox.url}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-glassbox-agent': 'bp-req-only',
        'x-glassbox-session': 'sess_bp_v11',
      },
      body: JSON.stringify({
        model: 'gpt-4o',
        messages: [{ role: 'user', content: 'Request only check' }],
      }),
    });
    const pendingReqOnly = await waitFor(async () => {
      const d = (await (await fetch(`${glassbox.url}/api/breakpoints/pending`)).json()) as {
        pending: Array<{ id: string; phase?: string }>;
      };
      return d.pending[0] ?? null;
    });
    expect(pendingReqOnly.phase).toBe('request');

    await fetch(`${glassbox.url}/api/breakpoints/pending/${pendingReqOnly.id}/resolve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'resume' }),
    });
    const reqOnlyRes = await reqOnlyPromise;
    expect(reqOnlyRes.status).toBe(200);
    expect(reqOnlyRes.headers.get('x-glassbox-breakpoint')).toBeNull();

    // 1c. Live check: phase: 'response' -> edit modifiedBody + modifiedStatusCode (plus validation)
    await fetch(`${glassbox.url}/api/settings`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        breakpoints: {
          enabled: true,
          timeoutSec: 30,
          rules: [
            {
              id: 'rule_res_only',
              name: 'Response intercept rule',
              enabled: true,
              phase: 'response',
              provider: 'openai',
              agentContains: 'bp-res-agent',
            },
          ],
        },
      }),
    });

    const editPromise = fetch(`${glassbox.url}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-glassbox-agent': 'bp-res-agent',
        'x-glassbox-session': 'sess_bp_v11',
      },
      body: JSON.stringify({
        model: 'gpt-4o',
        messages: [{ role: 'user', content: 'Trigger response edit' }],
      }),
    });

    const pendingEdit = await waitFor(async () => {
      const d = (await (await fetch(`${glassbox.url}/api/breakpoints/pending`)).json()) as {
        pending: Array<{
          id: string;
          phase?: string;
          responseStatusCode?: number;
          responseBody?: { choices?: Array<{ message?: { content?: string } }> };
        }>;
      };
      return d.pending[0] ?? null;
    });
    expect(pendingEdit.phase).toBe('response');
    expect(pendingEdit.responseStatusCode).toBe(200);
    expect(pendingEdit.responseBody?.choices?.[0]?.message?.content).toContain(
      'Trigger response edit',
    );

    // Invalid modifiedStatusCode rejected with 400 without consuming breakpoint
    const badStatusRes = await fetch(
      `${glassbox.url}/api/breakpoints/pending/${pendingEdit.id}/resolve`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'resume', modifiedStatusCode: 777 }),
      },
    );
    expect(badStatusRes.status).toBe(400);

    const resolveEdit = await fetch(
      `${glassbox.url}/api/breakpoints/pending/${pendingEdit.id}/resolve`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'resume',
          modifiedStatusCode: 202,
          modifiedBody: {
            id: 'cmpl_res_mutated',
            model: 'gpt-4o',
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: 'MUTATED_INBOUND_RESPONSE' },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 150, completion_tokens: 12 },
          },
        }),
      },
    );
    expect(resolveEdit.status).toBe(200);

    const editRes = await editPromise;
    expect(editRes.status).toBe(202);
    expect(editRes.headers.get('x-glassbox-breakpoint')).toBe('response-edited');
    const editJson = (await editRes.json()) as { choices: Array<{ message: { content: string } }> };
    expect(editJson.choices[0]!.message.content).toBe('MUTATED_INBOUND_RESPONSE');
    const editTrace = (await (
      await fetch(`${glassbox.url}/api/traces/${editRes.headers.get('x-glassbox-trace-id')}`)
    ).json()) as TraceRecord;
    expect(editTrace.httpStatus).toBe(202);
    expect(editTrace.outputText).toBe('MUTATED_INBOUND_RESPONSE');
    expect(editTrace.tags).toContain('breakpoint-response-edited');

    // 1d. Live check: response mock
    const mockPromise = fetch(`${glassbox.url}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-glassbox-agent': 'bp-res-agent',
        'x-glassbox-session': 'sess_bp_v11',
      },
      body: JSON.stringify({
        model: 'gpt-4o',
        messages: [{ role: 'user', content: 'Trigger response mock' }],
      }),
    });
    const pendingMock = await waitFor(async () => {
      const d = (await (await fetch(`${glassbox.url}/api/breakpoints/pending`)).json()) as {
        pending: Array<{ id: string; phase?: string }>;
      };
      return d.pending[0] ?? null;
    });
    expect(pendingMock.phase).toBe('response');

    await fetch(`${glassbox.url}/api/breakpoints/pending/${pendingMock.id}/resolve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'mock',
        mockStatusCode: 201,
        mockBody: {
          id: 'cmpl_res_mocked',
          model: 'gpt-4o',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'RESPONSE_SYNTHETIC_MOCK' },
            },
          ],
        },
      }),
    });
    const mockRes = await mockPromise;
    expect(mockRes.status).toBe(201);
    expect(mockRes.headers.get('x-glassbox-breakpoint')).toBe('response-mocked');
    const mockJson = (await mockRes.json()) as { choices: Array<{ message: { content: string } }> };
    expect(mockJson.choices[0]!.message.content).toBe('RESPONSE_SYNTHETIC_MOCK');
    const mockTrace = (await (
      await fetch(`${glassbox.url}/api/traces/${mockRes.headers.get('x-glassbox-trace-id')}`)
    ).json()) as TraceRecord;
    expect(mockTrace.outputText).toBe('RESPONSE_SYNTHETIC_MOCK');
    expect(mockTrace.tags).toContain('breakpoint-response-mocked');

    // 1e. Live check: response abort returning 499
    const abortPromise = fetch(`${glassbox.url}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-glassbox-agent': 'bp-res-agent',
        'x-glassbox-session': 'sess_bp_v11',
      },
      body: JSON.stringify({
        model: 'gpt-4o',
        messages: [{ role: 'user', content: 'Trigger response abort' }],
      }),
    });
    const pendingAbort = await waitFor(async () => {
      const d = (await (await fetch(`${glassbox.url}/api/breakpoints/pending`)).json()) as {
        pending: Array<{ id: string; phase?: string }>;
      };
      return d.pending[0] ?? null;
    });
    expect(pendingAbort.phase).toBe('response');

    await fetch(`${glassbox.url}/api/breakpoints/pending/${pendingAbort.id}/resolve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'abort',
        abortStatusCode: 499,
        abortMessage: 'Response blocked by developer',
      }),
    });
    const abortRes = await abortPromise;
    expect(abortRes.status).toBe(499);
    expect(abortRes.headers.get('x-glassbox-breakpoint')).toBe('response-aborted');
    const abortJson = (await abortRes.json()) as { error: { type: string; message: string } };
    expect(abortJson.error.type).toBe('breakpoint_response_aborted');
    const abortTrace = (await (
      await fetch(`${glassbox.url}/api/traces/${abortRes.headers.get('x-glassbox-trace-id')}`)
    ).json()) as TraceRecord;
    expect(abortTrace.status).toBe('error');
    expect(abortTrace.httpStatus).toBe(499);
    expect(abortTrace.tags).toContain('breakpoint-response-aborted');

    // 1f. Live check: unmodified response resume
    const unmodifiedPromise = fetch(`${glassbox.url}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-glassbox-agent': 'bp-res-agent',
        'x-glassbox-session': 'sess_bp_v11',
      },
      body: JSON.stringify({
        model: 'gpt-4o',
        messages: [{ role: 'user', content: 'Pass response unmodified' }],
      }),
    });
    const pendingUnmod = await waitFor(async () => {
      const d = (await (await fetch(`${glassbox.url}/api/breakpoints/pending`)).json()) as {
        pending: Array<{ id: string; phase?: string }>;
      };
      return d.pending[0] ?? null;
    });
    expect(pendingUnmod.phase).toBe('response');

    await fetch(`${glassbox.url}/api/breakpoints/pending/${pendingUnmod.id}/resolve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'resume' }),
    });
    const unmodRes = await unmodifiedPromise;
    expect(unmodRes.status).toBe(200);
    expect(unmodRes.headers.get('x-glassbox-breakpoint')).toBe('response-resumed');
    const unmodJson = (await unmodRes.json()) as {
      choices: Array<{ message: { content: string } }>;
    };
    expect(unmodJson.choices[0]!.message.content).toContain('Pass response unmodified');
    const unmodTrace = (await (
      await fetch(`${glassbox.url}/api/traces/${unmodRes.headers.get('x-glassbox-trace-id')}`)
    ).json()) as TraceRecord;
    expect(unmodTrace.tags).toContain('breakpoint-response-resumed');

    // 1g. Live check: phase: 'both' pauses request first, then pauses response on the same call
    await fetch(`${glassbox.url}/api/settings`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        breakpoints: {
          enabled: true,
          timeoutSec: 30,
          rules: [
            {
              id: 'rule_both_live',
              name: 'Bidirectional intercept',
              enabled: true,
              phase: 'both',
              provider: 'openai',
              agentContains: 'bp-both-agent',
            },
          ],
        },
      }),
    });

    const bothPromise = fetch(`${glassbox.url}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-glassbox-agent': 'bp-both-agent',
        'x-glassbox-session': 'sess_bp_v11',
      },
      body: JSON.stringify({
        model: 'gpt-4o',
        messages: [{ role: 'user', content: 'BOTH_ORIG' }],
      }),
    });

    const firstPause = await waitFor(async () => {
      const d = (await (await fetch(`${glassbox.url}/api/breakpoints/pending`)).json()) as {
        pending: Array<{ id: string; phase?: string }>;
      };
      return d.pending[0] ?? null;
    });
    expect(firstPause.phase).toBe('request');

    await fetch(`${glassbox.url}/api/breakpoints/pending/${firstPause.id}/resolve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'resume',
        modifiedBody: {
          model: 'gpt-4o',
          messages: [{ role: 'user', content: 'BOTH_REQ_EDITED' }],
        },
      }),
    });

    const secondPause = await waitFor(async () => {
      const d = (await (await fetch(`${glassbox.url}/api/breakpoints/pending`)).json()) as {
        pending: Array<{
          id: string;
          phase?: string;
          responseBody?: { choices?: Array<{ message?: { content?: string } }> };
        }>;
      };
      return d.pending.find((p) => p.id !== firstPause.id) ?? null;
    });
    expect(secondPause.phase).toBe('response');
    expect(secondPause.responseBody?.choices?.[0]?.message?.content).toContain('BOTH_REQ_EDITED');

    await fetch(`${glassbox.url}/api/breakpoints/pending/${secondPause.id}/resolve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'resume',
        modifiedStatusCode: 200,
        modifiedBody: {
          id: 'cmpl_both_final',
          model: 'gpt-4o',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'BOTH_REQ_AND_RES_EDITED' },
            },
          ],
        },
      }),
    });

    const bothRes = await bothPromise;
    expect(bothRes.status).toBe(200);
    expect(bothRes.headers.get('x-glassbox-breakpoint')).toBe('response-edited');
    const bothJson = (await bothRes.json()) as { choices: Array<{ message: { content: string } }> };
    expect(bothJson.choices[0]!.message.content).toBe('BOTH_REQ_AND_RES_EDITED');
    const bothTrace = (await (
      await fetch(`${glassbox.url}/api/traces/${bothRes.headers.get('x-glassbox-trace-id')}`)
    ).json()) as TraceRecord;
    expect(bothTrace.tags).toContain('breakpoint-edited');
    expect(bothTrace.tags).toContain('breakpoint-response-edited');

    // Clean up breakpoint rules for subsequent tests
    await fetch(`${glassbox.url}/api/settings`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ breakpoints: { enabled: false, timeoutSec: 120, rules: [] } }),
    });
  });

  test('2. Azure OpenAI: detection, deployment model extraction & api-key scrubbing with zero false PII_LEAK', async () => {
    const azurePath = '/openai/deployments/gpt-4o-prod/chat/completions';
    const azurePathWithQuery = `${azurePath}?api-version=2024-10-21`;

    expect(isProxyPath(azurePath)).toBe(true);
    expect(detectProvider(azurePathWithQuery, { 'api-key': 'az-secret-key-1234567890' })).toBe(
      'azure',
    );
    expect(
      detectProvider('/custom/chat?api-version=2024-10-21', { 'api-key': 'az-secret-1234' }),
    ).toBe('azure');

    const unitParsed = parseProviderRequest(
      'azure',
      { messages: [{ role: 'user', content: 'Hello Azure' }] },
      azurePathWithQuery,
    );
    expect(unitParsed.model).toBe('gpt-4o-prod');

    // Clear alerts before live Azure call so we assert zero false PII_LEAK alerts
    await fetch(`${glassbox.url}/api/alerts`, { method: 'DELETE' });

    const hitsBefore = upstreamHits.length;
    const azureRes = await fetch(`${glassbox.url}${azurePathWithQuery}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'api-key': 'azure-super-secret-hex-key-9876543210abcdef',
        'x-glassbox-session': 'sess_azure_v11',
        'x-glassbox-agent': 'azure-agent',
      },
      body: JSON.stringify({
        // Intentionally omit `model` to test deployment extraction E2E
        messages: [{ role: 'user', content: 'Summarize Azure latency SLOs' }],
      }),
    });
    expect(azureRes.status).toBe(200);
    const azureJson = (await azureRes.json()) as {
      choices: Array<{ message: { content: string } }>;
    };
    expect(azureJson.choices[0]!.message.content).toBe('Azure reply: Summarize Azure latency SLOs');

    // Confirm upstream received full path + query string + original api-key header
    const lastHit = upstreamHits[upstreamHits.length - 1]!;
    expect(upstreamHits.length).toBe(hitsBefore + 1);
    expect(lastHit.url).toBe(azurePathWithQuery);
    expect(lastHit.headers['api-key']).toBe('azure-super-secret-hex-key-9876543210abcdef');

    const traceId = azureRes.headers.get('x-glassbox-trace-id')!;
    const trace = (await (await fetch(`${glassbox.url}/api/traces/${traceId}`)).json()) as TraceRecord;
    expect(trace.provider).toBe('azure');
    expect(trace.model).toBe('gpt-4o-prod');
    expect(trace.requestHeaders['api-key']).toBe('[REDACTED:HEADER_SECRET]');
    expect(trace.redactionCount).toBe(0);
    expect(trace.redactedCategories).toEqual([]);

    // Also verify short api-key (<= 8 chars) is still scrubbed with redactionCount === 0
    const shortRes = await fetch(`${glassbox.url}${azurePathWithQuery}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'api-key': 'short12',
        'x-glassbox-session': 'sess_azure_v11',
      },
      body: JSON.stringify({
        messages: [{ role: 'user', content: 'Short key check' }],
      }),
    });
    expect(shortRes.status).toBe(200);
    const shortTrace = (await (
      await fetch(`${glassbox.url}/api/traces/${shortRes.headers.get('x-glassbox-trace-id')}`)
    ).json()) as TraceRecord;
    expect(shortTrace.requestHeaders['api-key']).toBe('[REDACTED:HEADER_SECRET]');
    expect(shortTrace.redactionCount).toBe(0);

    // Zero false PII_LEAK guardrail alerts emitted
    const alertsRes = (await (await fetch(`${glassbox.url}/api/alerts`)).json()) as {
      alerts: GuardrailAlert[];
    };
    expect(alertsRes.alerts.some((a) => a.rule === 'PII_LEAK')).toBe(false);
  });

  test('3. AWS Bedrock Converse: detection, URL-decoded model ID, tool/reasoning parsing, additive cache billing & cross-region pricing', async () => {
    const rawPath = '/model/us.anthropic.claude-sonnet-4-5-20250929-v1:0/converse';
    const encodedPath = '/model/us.anthropic.claude-sonnet-4-5-20250929-v1%3A0/converse';

    expect(isProxyPath(rawPath)).toBe(true);
    expect(isProxyPath(encodedPath)).toBe(true);
    expect(isProxyPath('/model/amazon.nova-pro-v1:0/converse-stream')).toBe(true);
    expect(detectProvider(rawPath, {})).toBe('bedrock');
    expect(detectProvider(encodedPath, {})).toBe('bedrock');

    // Unit parsing: URL-encoded model ID decoding + toolConfig + inferenceConfig + toolResult
    const parsedReq = parseBedrockRequest(
      {
        system: [{ text: 'You are a cloud SRE assistant.' }],
        messages: [
          { role: 'user', content: [{ text: 'Check p99 latency' }] },
          {
            role: 'assistant',
            content: [
              { reasoningContent: { reasoningText: { text: 'Need CloudWatch query' } } },
              {
                toolUse: {
                  toolUseId: 'tu_1',
                  name: 'query_cloudwatch',
                  input: { region: 'us-east-1' },
                },
              },
            ],
          },
          {
            role: 'user',
            content: [
              {
                toolResult: {
                  toolUseId: 'tu_1',
                  content: [{ json: { p99Ms: 142 } }],
                },
              },
            ],
          },
        ],
        toolConfig: {
          tools: [
            {
              toolSpec: {
                name: 'query_cloudwatch',
                description: 'Fetch AWS CloudWatch metrics',
                inputSchema: {
                  json: {
                    type: 'object',
                    properties: { region: { type: 'string' }, metric: { type: 'string' } },
                    required: ['region'],
                  },
                },
              },
            },
          ],
        },
        inferenceConfig: { temperature: 0.25 },
      },
      encodedPath,
    );
    expect(parsedReq.model).toBe('us.anthropic.claude-sonnet-4-5-20250929-v1:0');
    expect(parsedReq.systemPrompt).toBe('You are a cloud SRE assistant.');
    expect(parsedReq.temperature).toBe(0.25);
    expect(parsedReq.tools.length).toBe(1);
    expect(parsedReq.tools[0]!.name).toBe('query_cloudwatch');
    expect((parsedReq.tools[0]!.parameters as { type?: string }).type).toBe('object');
    expect(parsedReq.messages[1]!.thinking).toBe('Need CloudWatch query');
    expect(parsedReq.messages[1]!.toolCalls?.[0]!.name).toBe('query_cloudwatch');
    expect(parsedReq.messages[2]!.role).toBe('tool');
    expect(parsedReq.messages[2]!.content).toContain('142');

    // Unit response parsing: reasoningContent + toolUse + additive usage
    const parsedRes = parseBedrockResponse({
      output: {
        message: {
          role: 'assistant',
          content: [
            { reasoningContent: { reasoningText: { text: 'Thinking step' } } },
            { text: 'Running query.' },
            { toolUse: { toolUseId: 'tu_2', name: 'query_cloudwatch', input: { metric: 'CPU' } } },
          ],
        },
      },
      stopReason: 'tool_use',
      usage: {
        inputTokens: 100_000,
        cacheReadInputTokens: 500_000,
        cacheWriteInputTokens: 400_000,
        outputTokens: 100_000,
      },
    });
    expect(parsedRes.outputThinking).toBe('Thinking step');
    expect(parsedRes.outputText).toBe('Running query.');
    expect(parsedRes.outputToolCalls.length).toBe(1);
    expect(parsedRes.outputToolCalls[0]!.name).toBe('query_cloudwatch');
    expect(parsedRes.inputTokens).toBe(1_000_000);
    expect(parsedRes.cachedTokens).toBe(500_000);
    expect(parsedRes.cacheCreationTokens).toBe(400_000);
    expect(parsedRes.outputTokens).toBe(100_000);
    expect(parsedRes.stopReason).toBe('tool_use');

    // Unit streaming parser
    const parsedSse = parseBedrockSSE(
      [
        'event: contentBlockDelta',
        'data: {"contentBlockIndex":0,"delta":{"reasoningContent":{"reasoningText":{"text":"Plan"}}}}',
        '',
        'event: contentBlockDelta',
        'data: {"contentBlockIndex":1,"delta":{"text":"Hello Bedrock"}}',
        '',
        'event: contentBlockStart',
        'data: {"contentBlockIndex":2,"start":{"toolUse":{"toolUseId":"tu_s1","name":"get_logs"}}}',
        '',
        'event: contentBlockDelta',
        'data: {"contentBlockIndex":2,"delta":{"toolUse":{"input":"{\\"limit\\":5}"}}}',
        '',
        'event: metadata',
        'data: {"usage":{"inputTokens":200,"cacheReadInputTokens":100,"cacheWriteInputTokens":50,"outputTokens":25}}',
        '',
      ].join('\n'),
    );
    expect(parsedSse.outputThinking).toBe('Plan');
    expect(parsedSse.outputText).toBe('Hello Bedrock');
    expect(parsedSse.outputToolCalls[0]!.name).toBe('get_logs');
    expect(parsedSse.inputTokens).toBe(350);
    expect(parsedSse.cachedTokens).toBe(100);
    expect(parsedSse.cacheCreationTokens).toBe(50);

    // Cross-region & Bedrock pricing resolution + 1.25x cache write billing
    const usPricing = resolveModelPricing(
      'us.anthropic.claude-sonnet-4-5-20250929-v1:0',
      'bedrock',
    );
    const euPricing = resolveModelPricing(
      'eu.anthropic.claude-sonnet-4-5-20250929-v1:0',
      'bedrock',
    );
    const novaPricing = resolveModelPricing('amazon.nova-pro:0', 'bedrock');
    expect(usPricing.provider).toBe('bedrock');
    expect(usPricing.inputPer1M).toBe(3.0);
    expect(usPricing.outputPer1M).toBe(15.0);
    expect(usPricing.cachedInputPer1M).toBe(0.3);
    expect(euPricing.inputPer1M).toBe(3.0);
    expect(euPricing.outputPer1M).toBe(15.0);
    expect(novaPricing.provider).toBe('bedrock');
    expect(novaPricing.inputPer1M).toBe(0.8);
    expect(novaPricing.outputPer1M).toBe(3.2);
    expect(novaPricing.cachedInputPer1M).toBe(0.2);

    // Additive cost check: 100k uncached ($0.30) + 500k cached ($0.15) + 400k cache write @1.25x ($1.50) + 100k output ($1.50) = $3.45
    const expectedCost = calculateCost(
      'us.anthropic.claude-sonnet-4-5-20250929-v1:0',
      1_000_000,
      100_000,
      500_000,
      'bedrock',
      undefined,
      400_000,
    );
    expect(expectedCost).toBe(3.45);

    // Live E2E proxy call to Bedrock Converse with URL-encoded model ID
    const bedrockRes = await fetch(`${glassbox.url}${encodedPath}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer aws-bedrock-token-secret-1234567890',
        'x-glassbox-session': 'sess_bedrock_v11',
        'x-glassbox-agent': 'bedrock-sre',
      },
      body: JSON.stringify({
        system: [{ text: 'Monitor AWS production services.' }],
        messages: [{ role: 'user', content: [{ text: 'Check us-east-1 p99' }] }],
        toolConfig: {
          tools: [
            {
              toolSpec: {
                name: 'query_cloudwatch',
                description: 'Query CloudWatch metrics',
                inputSchema: {
                  json: { type: 'object', properties: { metric: { type: 'string' } } },
                },
              },
            },
          ],
        },
        inferenceConfig: { temperature: 0.1 },
      }),
    });
    expect(bedrockRes.status).toBe(200);
    const traceId = bedrockRes.headers.get('x-glassbox-trace-id')!;
    const trace = (await (await fetch(`${glassbox.url}/api/traces/${traceId}`)).json()) as TraceRecord;
    expect(trace.provider).toBe('bedrock');
    expect(trace.model).toBe('us.anthropic.claude-sonnet-4-5-20250929-v1:0');
    expect(trace.tools.length).toBe(1);
    expect(trace.tools[0]!.name).toBe('query_cloudwatch');
    expect(trace.outputThinking).toContain('cluster latency');
    expect(trace.outputToolCalls.length).toBe(1);
    expect(trace.outputToolCalls[0]!.name).toBe('query_cloudwatch');
    expect(trace.inputTokens).toBe(1_000_000);
    expect(trace.cachedTokens).toBe(500_000);
    expect(trace.cacheCreationTokens).toBe(400_000);
    expect(trace.outputTokens).toBe(100_000);
    expect(trace.costUsd).toBe(3.45);
    expect(trace.requestHeaders.authorization).toBe('[REDACTED:HEADER_SECRET]');
    expect(trace.redactionCount).toBe(0);
  });

  test('4. Anthropic cache_control Breakpoint Linter: unit & live /v1/messages E2E', async () => {
    // 4a. Unit checks
    const missed = lintAnthropicCacheControl(
      {
        model: 'claude-sonnet-4-5',
        system: 'Long static system instructions...',
        messages: [{ role: 'user', content: 'Analyze logs' }],
      },
      2048,
      'claude-sonnet-4-5',
    );
    expect(missed.length).toBe(1);
    expect(missed[0]!.code).toBe('CACHE_CONTROL_MISSED');
    expect(missed[0]!.severity).toBe('warn');
    expect((missed[0]!.metricValue ?? 0) > 0).toBe(true);
    expect(missed[0]!.recommendation).toContain('cache_control');

    // Below 1024-token threshold -> no warning
    const smallClean = lintAnthropicCacheControl(
      {
        model: 'claude-sonnet-4-5',
        messages: [{ role: 'user', content: 'Hi' }],
      },
      512,
      'claude-sonnet-4-5',
    );
    expect(smallClean).toEqual([]);

    // >4 markers -> CACHE_CONTROL_INVALID (severity: 'critical')
    const invalid = lintAnthropicCacheControl(
      {
        model: 'claude-sonnet-4-5',
        system: [
          { type: 'text', text: 'Part 1', cache_control: { type: 'ephemeral' } },
          { type: 'text', text: 'Part 2', cache_control: { type: 'ephemeral' } },
        ],
        tools: [
          { name: 't1', input_schema: {}, cache_control: { type: 'ephemeral' } },
          { name: 't2', input_schema: {}, cache_control: { type: 'ephemeral' } },
        ],
        messages: [
          {
            role: 'user',
            content: [{ type: 'text', text: 'Turn 1', cache_control: { type: 'ephemeral' } }],
          },
        ],
      },
      4000,
      'claude-sonnet-4-5',
    );
    expect(invalid.length).toBe(1);
    expect(invalid[0]!.code).toBe('CACHE_CONTROL_INVALID');
    expect(invalid[0]!.severity).toBe('critical');
    expect(invalid[0]!.metricValue).toBe(5);

    // Valid 1-4 markers -> 0 warnings
    const validOne = lintAnthropicCacheControl(
      {
        model: 'claude-sonnet-4-5',
        system: [{ type: 'text', text: 'Static sys', cache_control: { type: 'ephemeral' } }],
        messages: [{ role: 'user', content: 'Hello' }],
      },
      4096,
      'claude-sonnet-4-5',
    );
    expect(validOne).toEqual([]);

    const validFour = lintAnthropicCacheControl(
      {
        model: 'claude-sonnet-4-5',
        system: [{ type: 'text', text: 'Sys', cache_control: { type: 'ephemeral' } }],
        tools: [{ name: 'search', input_schema: {}, cache_control: { type: 'ephemeral' } }],
        messages: [
          {
            role: 'user',
            content: [{ type: 'text', text: 'U1', cache_control: { type: 'ephemeral' } }],
          },
          {
            role: 'assistant',
            content: [{ type: 'text', text: 'A1', cache_control: { type: 'ephemeral' } }],
          },
        ],
      },
      4096,
      'claude-sonnet-4-5',
    );
    expect(validFour).toEqual([]);

    // 4b. Live /v1/messages E2E verification
    const missedRes = await fetch(`${glassbox.url}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'anthropic-version': '2023-06-01',
        'x-glassbox-session': 'sess_anth_lint_v11',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-5',
        max_tokens: 256,
        metadata: { test_input_tokens: 2400 },
        system: 'You are an SRE assistant with detailed runbooks.',
        messages: [{ role: 'user', content: 'Check error budget' }],
      }),
    });
    expect(missedRes.status).toBe(200);
    const missedTrace = (await (
      await fetch(`${glassbox.url}/api/traces/${missedRes.headers.get('x-glassbox-trace-id')}`)
    ).json()) as TraceRecord;
    expect(missedTrace.warnings.some((w) => w.code === 'CACHE_CONTROL_MISSED')).toBe(true);

    const invalidRes = await fetch(`${glassbox.url}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'anthropic-version': '2023-06-01',
        'x-glassbox-session': 'sess_anth_lint_v11',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-5',
        max_tokens: 256,
        metadata: { test_input_tokens: 2400 },
        system: [
          { type: 'text', text: 'S1', cache_control: { type: 'ephemeral' } },
          { type: 'text', text: 'S2', cache_control: { type: 'ephemeral' } },
          { type: 'text', text: 'S3', cache_control: { type: 'ephemeral' } },
        ],
        tools: [{ name: 't1', input_schema: {}, cache_control: { type: 'ephemeral' } }],
        messages: [
          {
            role: 'user',
            content: [{ type: 'text', text: 'U1', cache_control: { type: 'ephemeral' } }],
          },
        ],
      }),
    });
    expect(invalidRes.status).toBe(200);
    const invalidTrace = (await (
      await fetch(`${glassbox.url}/api/traces/${invalidRes.headers.get('x-glassbox-trace-id')}`)
    ).json()) as TraceRecord;
    const invalidWarn = invalidTrace.warnings.find((w) => w.code === 'CACHE_CONTROL_INVALID');
    expect(invalidWarn).toBeDefined();
    expect(invalidWarn!.severity).toBe('critical');

    const cleanRes = await fetch(`${glassbox.url}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'anthropic-version': '2023-06-01',
        'x-glassbox-session': 'sess_anth_lint_v11',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-5',
        max_tokens: 256,
        metadata: { test_input_tokens: 2400 },
        system: [{ type: 'text', text: 'Cached system', cache_control: { type: 'ephemeral' } }],
        messages: [{ role: 'user', content: 'Clean cached call' }],
      }),
    });
    expect(cleanRes.status).toBe(200);
    const cleanTrace = (await (
      await fetch(`${glassbox.url}/api/traces/${cleanRes.headers.get('x-glassbox-trace-id')}`)
    ).json()) as TraceRecord;
    expect(
      cleanTrace.warnings.filter(
        (w) => w.code === 'CACHE_CONTROL_MISSED' || w.code === 'CACHE_CONTROL_INVALID',
      ),
    ).toEqual([]);
  });

  test('5. HAR 1.2 Export: exportTracesToHar(), GET /api/export?format=har & CLI export --format har', async () => {
    const traces = glassbox.store.getAllTraces(50);
    expect(traces.length).toBeGreaterThanOrEqual(3);

    // 5a. Unit schema verification
    const harRaw = exportTracesToHar(traces);
    const har = JSON.parse(harRaw) as {
      log: {
        version: string;
        creator: { name: string; version: string };
        pages: unknown[];
        entries: Array<{
          startedDateTime: string;
          time: number;
          request: {
            method: string;
            url: string;
            httpVersion: string;
            headers: Array<{ name: string; value: string }>;
            queryString: Array<{ name: string; value: string }>;
            bodySize: number;
            postData?: { mimeType: string; text: string };
          };
          response: {
            status: number;
            statusText: string;
            httpVersion: string;
            headers: Array<{ name: string; value: string }>;
            content: { size: number; mimeType: string; text: string };
            bodySize: number;
          };
          timings: { send: number; wait: number; receive: number };
          _glassbox: { traceId: string; provider: string; model: string };
        }>;
      };
    };
    expect(har.log.version).toBe('1.2');
    expect(har.log.creator.name).toBe('Glassbox');
    expect(har.log.creator.version).toBe(GLASSBOX_VERSION);
    expect(Array.isArray(har.log.pages)).toBe(true);
    expect(har.log.entries.length).toBe(traces.length);

    const first = har.log.entries[0]!;
    expect(Date.parse(first.startedDateTime)).toBeGreaterThan(0);
    expect(first.time).toBeGreaterThanOrEqual(0);
    expect(first.request.httpVersion).toBe('HTTP/1.1');
    expect(first.request.url).toMatch(/^https?:\/\//);
    expect(first.response.httpVersion).toBe('HTTP/1.1');
    expect(typeof first.response.content.mimeType).toBe('string');
    expect(first.timings.wait).toBeGreaterThanOrEqual(0);
    expect(first.timings.receive).toBeGreaterThanOrEqual(0);
    expect(first._glassbox.traceId).toBeTruthy();

    // Verify Bedrock & Azure entries exist in HAR
    expect(har.log.entries.some((e) => e._glassbox.provider === 'azure')).toBe(true);
    expect(har.log.entries.some((e) => e._glassbox.provider === 'bedrock')).toBe(true);

    // 5b. HTTP API export
    const apiRes = await fetch(`${glassbox.url}/api/export?format=har`);
    expect(apiRes.status).toBe(200);
    expect(apiRes.headers.get('content-disposition')).toContain('glassbox-traces.har');
    const apiHar = (await apiRes.json()) as { log: { version: string; entries: unknown[] } };
    expect(apiHar.log.version).toBe('1.2');
    expect(apiHar.log.entries.length).toBe(traces.length);

    // 5c. CLI export --format har
    const cliDbPath = path.join(tmpDir, 'har-cli.db');
    const cliHarOut = path.join(tmpDir, 'exported.har');
    const cliStore = new GlassboxStore(cliDbPath);
    for (const t of traces.slice(0, 3)) {
      cliStore.insertTrace(t);
    }
    cliStore.close();

    const cliRes = runCli(['export', '--format', 'har', '--db', cliDbPath, '--out', cliHarOut]);
    expect(cliRes.status).toBe(0);
    expect(fs.existsSync(cliHarOut)).toBe(true);
    const cliHar = JSON.parse(fs.readFileSync(cliHarOut, 'utf8')) as {
      log: { version: string; creator: { name: string }; entries: unknown[] };
    };
    expect(cliHar.log.version).toBe('1.2');
    expect(cliHar.log.creator.name).toBe('Glassbox');
    expect(cliHar.log.entries.length).toBe(3);
  });

  test('6. Cassette VCR Bundle Export/Import (API + CLI) & Strict Replay 200 HIT / 404 MISS', async () => {
    const dbSource = path.join(tmpDir, 'vcr-source.db');
    const dbCliImported = path.join(tmpDir, 'vcr-cli-imported.db');
    const bundlePath = path.join(tmpDir, 'cassettes-bundle.json');

    const sourceServer = await startServer({
      port: 0,
      host: '127.0.0.1',
      dbPath: dbSource,
      mode: 'record',
    });
    const apiTargetServer = await startServer({
      port: 0,
      host: '127.0.0.1',
      dbPath: ':memory:',
      mode: 'replay',
    });

    let cliReplayServer: GlassboxServerInstance | null = null;

    try {
      sourceServer.store.updateSettings({
        upstreams: {
          openai: mockUpstreamUrl,
          anthropic: mockUpstreamUrl,
          gemini: mockUpstreamUrl,
          ollama: mockUpstreamUrl,
          mcp: mockUpstreamUrl,
          azure: mockUpstreamUrl,
          bedrock: mockUpstreamUrl,
        },
      });
      apiTargetServer.store.updateSettings({
        upstreams: {
          openai: mockUpstreamUrl,
          anthropic: mockUpstreamUrl,
          gemini: mockUpstreamUrl,
          ollama: mockUpstreamUrl,
          mcp: mockUpstreamUrl,
          azure: mockUpstreamUrl,
          bedrock: mockUpstreamUrl,
        },
        security: {
          ...apiTargetServer.store.getSettings().security,
          strictReplay: true,
        },
      });

      const recordedPayload = {
        model: 'gpt-4o',
        temperature: 0,
        messages: [{ role: 'user', content: 'Deterministic VCR bundle prompt' }],
      };

      // Record on sourceServer
      const recRes = await fetch(`${sourceServer.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(recordedPayload),
      });
      expect(recRes.status).toBe(200);
      expect(sourceServer.store.listCassettes().length).toBe(1);

      // 6a. HTTP GET /api/cassettes/export
      const exportRes = await fetch(`${sourceServer.url}/api/cassettes/export`);
      expect(exportRes.status).toBe(200);
      expect(exportRes.headers.get('content-disposition')).toContain('glassbox-cassettes.json');
      const bundle = (await exportRes.json()) as {
        format: string;
        version: number;
        exportedAt: string;
        cassettes: Array<{ cacheKey: string; model: string }>;
      };
      expect(bundle.format).toBe('glassbox-cassettes');
      expect(bundle.version).toBe(1);
      expect(bundle.cassettes.length).toBe(1);

      // Malformed import body rejected with 400
      const badImport = await fetch(`${apiTargetServer.url}/api/cassettes/import`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ notCassettes: true }),
      });
      expect(badImport.status).toBe(400);

      // 6b. HTTP POST /api/cassettes/import (valid + 1 invalid skipped)
      const importRes = await fetch(`${apiTargetServer.url}/api/cassettes/import`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          cassettes: [...bundle.cassettes, { cacheKey: '', provider: 'invalid' }],
        }),
      });
      expect(importRes.status).toBe(200);
      const importJson = (await importRes.json()) as {
        ok: boolean;
        importedCount: number;
        skippedCount: number;
      };
      expect(importJson.ok).toBe(true);
      expect(importJson.importedCount).toBe(1);
      expect(importJson.skippedCount).toBe(1);

      // Replay HIT on apiTargetServer -> HTTP 200, $0 cost, 0 upstream hits
      const hitsBeforeApiReplay = upstreamHits.length;
      const apiHitRes = await fetch(`${apiTargetServer.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(recordedPayload),
      });
      expect(apiHitRes.status).toBe(200);
      expect(apiHitRes.headers.get('x-glassbox-cache')).toBe('HIT');
      const apiHitTrace = (await (
        await fetch(
          `${apiTargetServer.url}/api/traces/${apiHitRes.headers.get('x-glassbox-trace-id')}`,
        )
      ).json()) as TraceRecord;
      expect(apiHitTrace.costUsd).toBe(0);
      expect(apiHitTrace.cacheHit).toBe(true);
      expect(upstreamHits.length).toBe(hitsBeforeApiReplay);

      // Replay MISS under strictReplay -> HTTP 404, 0 upstream hits
      const apiMissRes = await fetch(`${apiTargetServer.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'gpt-4o',
          temperature: 0,
          messages: [{ role: 'user', content: 'Unrecorded strict miss prompt' }],
        }),
      });
      expect(apiMissRes.status).toBe(404);
      expect(apiMissRes.headers.get('x-glassbox-cache')).toBe('MISS');
      const missJson = (await apiMissRes.json()) as { error: { type: string } };
      expect(missJson.error.type).toBe('cassette_miss');
      expect(upstreamHits.length).toBe(hitsBeforeApiReplay);

      // 6c. CLI cassettes export & cassettes import into brand-new SQLite DB
      await sourceServer.close();

      const cliExport = runCli(['cassettes', 'export', '--db', dbSource, '--out', bundlePath]);
      expect(cliExport.status).toBe(0);
      expect(fs.existsSync(bundlePath)).toBe(true);

      const cliImport = runCli([
        'cassettes',
        'import',
        bundlePath,
        '--db',
        dbCliImported,
        '--json',
      ]);
      expect(cliImport.status).toBe(0);
      const cliImportJson = JSON.parse(cliImport.stdout) as {
        ok: boolean;
        importedCount: number;
        skippedCount: number;
      };
      expect(cliImportJson.ok).toBe(true);
      expect(cliImportJson.importedCount).toBe(1);
      expect(cliImportJson.skippedCount).toBe(0);

      // Boot fresh server on brand-new imported SQLite DB with strictReplay enabled
      cliReplayServer = await startServer({
        port: 0,
        host: '127.0.0.1',
        dbPath: dbCliImported,
        mode: 'replay',
      });
      cliReplayServer.store.updateSettings({
        security: {
          ...cliReplayServer.store.getSettings().security,
          strictReplay: true,
        },
      });

      const hitsBeforeCliReplay = upstreamHits.length;
      const cliHitRes = await fetch(`${cliReplayServer.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(recordedPayload),
      });
      expect(cliHitRes.status).toBe(200);
      expect(cliHitRes.headers.get('x-glassbox-cache')).toBe('HIT');
      const cliHitJson = (await cliHitRes.json()) as {
        choices: Array<{ message: { content: string } }>;
      };
      expect(cliHitJson.choices[0]!.message.content).toContain('Deterministic VCR bundle prompt');
      const cliHitTrace = (await (
        await fetch(
          `${cliReplayServer.url}/api/traces/${cliHitRes.headers.get('x-glassbox-trace-id')}`,
        )
      ).json()) as TraceRecord;
      expect(cliHitTrace.costUsd).toBe(0);

      const cliMissRes = await fetch(`${cliReplayServer.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'gpt-4o',
          messages: [{ role: 'user', content: 'Brand new unrecorded prompt' }],
        }),
      });
      expect(cliMissRes.status).toBe(404);
      expect(cliMissRes.headers.get('x-glassbox-cache')).toBe('MISS');
      expect(upstreamHits.length).toBe(hitsBeforeCliReplay);
    } finally {
      await apiTargetServer.close().catch(() => {});
      await sourceServer.close().catch(() => {});
      if (cliReplayServer) {
        await cliReplayServer.close().catch(() => {});
      }
    }
  });

  test('7. Webhook allowPrivateUpstreams passthrough: blocks private webhook when false, delivers when true', async () => {
    const sampleAlert: GuardrailAlert = {
      id: 'alt_wh_v11',
      severity: 'warn',
      rule: 'PII_LEAK',
      title: 'Private webhook SSRF check',
      message: 'Testing allowPrivateUpstreams passthrough.',
      sessionId: 'sess_wh_v11',
      traceId: 'tr_wh_v11',
      metricValue: 1,
      threshold: 0,
      acknowledged: false,
      createdAt: new Date().toISOString(),
    };

    // 7a. Unit check on dispatchAlertWebhook
    const hitsBefore = webhookHits.length;
    const blockedUnit = await dispatchAlertWebhook(webhookReceiverUrl, sampleAlert, false);
    expect(blockedUnit.ok).toBe(false);
    expect(blockedUnit.error).toBeTruthy();
    expect(webhookHits.length).toBe(hitsBefore);

    const allowedUnit = await dispatchAlertWebhook(webhookReceiverUrl, sampleAlert, true);
    expect(allowedUnit.ok).toBe(true);
    expect(allowedUnit.status).toBe(200);
    expect(webhookHits.length).toBe(hitsBefore + 1);
    expect(webhookHits[webhookHits.length - 1]!.event).toBe('glassbox.guardrail.alert');

    // 7b. Live API /api/guardrails/test-webhook respects settings.security.allowPrivateUpstreams
    await fetch(`${glassbox.url}/api/settings`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        security: {
          ...glassbox.store.getSettings().security,
          allowPrivateUpstreams: false,
        },
        guardrails: {
          ...glassbox.store.getSettings().guardrails,
          webhookUrl: webhookReceiverUrl,
        },
      }),
    });

    const hitsBeforeBlockedApi = webhookHits.length;
    const blockedApiRes = await fetch(`${glassbox.url}/api/guardrails/test-webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ webhookUrl: webhookReceiverUrl }),
    });
    expect(blockedApiRes.status).toBe(403);
    expect(webhookHits.length).toBe(hitsBeforeBlockedApi);

    // Enable allowPrivateUpstreams -> /api/guardrails/test-webhook delivers to 127.0.0.1
    await fetch(`${glassbox.url}/api/settings`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        security: {
          ...glassbox.store.getSettings().security,
          allowPrivateUpstreams: true,
        },
      }),
    });

    const allowedApiRes = await fetch(`${glassbox.url}/api/guardrails/test-webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ webhookUrl: webhookReceiverUrl }),
    });
    expect(allowedApiRes.status).toBe(200);
    const allowedApiJson = (await allowedApiRes.json()) as { ok: boolean; status: number };
    expect(allowedApiJson.ok).toBe(true);
    expect(allowedApiJson.status).toBe(200);
    expect(webhookHits.length).toBe(hitsBeforeBlockedApi + 1);

    // 7c. Live proxy post-trace guardrail alert dispatches to private webhook when enabled
    const hitsBeforeProxyAlert = webhookHits.length;
    const piiRes = await fetch(`${glassbox.url}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-glassbox-session': 'sess_wh_pii_v11',
      },
      body: JSON.stringify({
        model: 'gpt-4o',
        messages: [{ role: 'user', content: 'Send invoice to billing@acme-corp.test please' }],
      }),
    });
    expect(piiRes.status).toBe(200);

    const receivedProxyWebhook = await waitFor(async () => {
      if (webhookHits.length > hitsBeforeProxyAlert) {
        return webhookHits[webhookHits.length - 1]!;
      }
      return null;
    });
    expect(receivedProxyWebhook.event).toBe('glassbox.guardrail.alert');
    expect(receivedProxyWebhook.alert?.rule).toBe('PII_LEAK');

    // Restore safe defaults
    await fetch(`${glassbox.url}/api/settings`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        security: {
          ...glassbox.store.getSettings().security,
          allowPrivateUpstreams: false,
        },
        guardrails: {
          ...glassbox.store.getSettings().guardrails,
          webhookUrl: '',
        },
      }),
    });
  });
});
