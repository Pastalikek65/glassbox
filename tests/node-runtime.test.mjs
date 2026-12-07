import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const isBunRuntime = typeof process.versions?.bun === 'string';

if (isBunRuntime) {
  test.skip('Node.js 22+ dual-runtime suite runs under `node --test tests/node-runtime.test.mjs`', () => {});
} else {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(__dirname, '..');
  const cliEntry = path.join(repoRoot, 'dist', 'cli', 'index.js');
  const distIndexUrl = new URL('../dist/index.js', import.meta.url);

  const {
    GLASSBOX_VERSION,
    GlassboxStore,
    analyzePromptCacheBreak,
    createDemoSeedData,
    exportTracesToHar,
    startServer,
  } = await import(distIndexUrl.href);

  async function waitFor(fn, timeoutMs = 4000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const val = await fn();
      if (val) return val;
      await new Promise((r) => setTimeout(r, 35));
    }
    throw new Error(`waitFor timed out after ${timeoutMs}ms`);
  }

  describe('Glassbox Native Node.js 22+ Dual-Runtime Suite (node:sqlite + compiled dist/)', () => {
    let mockUpstream;
    let mockUpstreamUrl = '';
    let glassbox;
    let authedGlassbox;

    before(async () => {
      assert.equal(
        typeof process.versions.bun,
        'undefined',
        'Expected pure Node.js runtime (not Bun)',
      );

      mockUpstream = http.createServer(async (req, res) => {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const raw = Buffer.concat(chunks).toString('utf8');
        const body = raw ? JSON.parse(raw) : {};

        if (req.url === '/v1/messages') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'msg_node_cache_1',
              model: body.model || 'claude-sonnet-4-5',
              content: [{ type: 'text', text: 'Node Anthropic cache response.' }],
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

        if (req.url && req.url.startsWith('/openai/deployments/')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'cmpl_node_azure_1',
              choices: [
                {
                  index: 0,
                  message: { role: 'assistant', content: 'Hello from Node Azure upstream!' },
                  finish_reason: 'stop',
                },
              ],
              usage: { prompt_tokens: 90, completion_tokens: 20 },
            }),
          );
          return;
        }

        if (req.url && /^\/model\/[^/]+\/converse$/i.test(req.url)) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              output: {
                message: {
                  role: 'assistant',
                  content: [
                    {
                      reasoningContent: {
                        reasoningText: { text: 'Node Bedrock reasoning step' },
                      },
                    },
                    { text: 'Hello from Node Bedrock Converse!' },
                    {
                      toolUse: {
                        toolUseId: 'tu_node_1',
                        name: 'describe_instances',
                        input: { region: 'us-east-1' },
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

        if (body.stream === true) {
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache',
          });
          res.write(
            'data: {"id":"cmpl_node_s","model":"gpt-4o","choices":[{"delta":{"content":"Node "}}]}\n\n',
          );
          res.write(
            'data: {"id":"cmpl_node_s","model":"gpt-4o","choices":[{"delta":{"content":"SSE!"}}],"usage":{"prompt_tokens":20,"completion_tokens":5}}\n\n',
          );
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }

        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'cmpl_node_1',
            model: body.model || 'gpt-4o',
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: 'Hello from Node upstream!' },
              },
            ],
            usage: { prompt_tokens: 120, completion_tokens: 30 },
          }),
        );
      });

      await new Promise((resolve) => mockUpstream.listen(0, '127.0.0.1', resolve));
      const addr = mockUpstream.address();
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
          ollama: 'http://127.0.0.1:11434',
          mcp: mockUpstreamUrl,
          azure: mockUpstreamUrl,
          bedrock: mockUpstreamUrl,
        },
      });

      authedGlassbox = await startServer({
        port: 0,
        host: '127.0.0.1',
        dbPath: ':memory:',
        authToken: 'node-secret-token',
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

    after(async () => {
      if (glassbox) await glassbox.close();
      if (authedGlassbox) await authedGlassbox.close();
      if (mockUpstream) {
        await new Promise((resolve) => mockUpstream.close(resolve));
      }
    });

    test('1. Real node:sqlite + FTS5 handles seed, colon queries, NUL bytes, pruning & vacuum', () => {
      const store = new GlassboxStore(':memory:');
      try {
        assert.equal(store.fts5Enabled, true, 'node:sqlite should have FTS5 enabled');
        const demo = createDemoSeedData();
        store.seedDemoData(demo);
        assert.equal(store.countTraces(), demo.traces.length);

        // Normal FTS5 search
        const normal = store.listTraces({ q: 'database', limit: 20 });
        assert.ok(normal.total > 0, 'Expected FTS5 search to match seeded traces');

        // Colon query (previously caused FTS5 column syntax error)
        const colon = store.listTraces({ q: 'mcp:tools/call', limit: 20 });
        assert.ok(colon.total >= 1, 'Expected colon query mcp:tools/call to match MCP trace');

        // NUL byte query (must never throw)
        const nul = store.listTraces({ q: 'foo\x00bar', limit: 20 });
        assert.ok(Array.isArray(nul.items));

        // Projected session summary & transactional prune + vacuum
        const summary = store.getSessionSummary('sess_research_loop');
        assert.ok(summary && summary.traceCount >= 4);

        const pruned = store.pruneTraces({ maxTraces: 3, maxAgeDays: 365, keepStarred: true });
        assert.ok(pruned.deletedCount > 0);
        const vac = store.vacuum();
        assert.equal(typeof vac.afterBytes, 'number');
      } finally {
        store.close();
      }
    });

    test('2. Proxy E2E under Node: OpenAI JSON/SSE, Anthropic cache billing, SSRF, auth & breakpoints', async () => {
      // OpenAI JSON + header secret scrubbing without fake PII_LEAK
      const oaiRes = await fetch(`${glassbox.url}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer sk-proj-nodesecret1234567890abcdefghij',
          'x-glassbox-session': 'sess_node_e2e',
        },
        body: JSON.stringify({
          model: 'gpt-4o',
          messages: [{ role: 'user', content: 'Ping from Node 22+' }],
        }),
      });
      assert.equal(oaiRes.status, 200);
      const oaiTraceId = oaiRes.headers.get('x-glassbox-trace-id');
      assert.ok(oaiTraceId);
      const oaiTrace = await (await fetch(`${glassbox.url}/api/traces/${oaiTraceId}`)).json();
      assert.equal(oaiTrace.outputText, 'Hello from Node upstream!');
      assert.equal(oaiTrace.requestHeaders.authorization, '[REDACTED:HEADER_SECRET]');
      assert.equal(oaiTrace.redactionCount, 0);

      // OpenAI SSE streaming
      const sseRes = await fetch(`${glassbox.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'gpt-4o',
          stream: true,
          messages: [{ role: 'user', content: 'Stream from Node' }],
        }),
      });
      assert.equal(sseRes.status, 200);
      const sseText = await sseRes.text();
      assert.ok(sseText.includes('Node ') && sseText.includes('SSE!'));

      // Anthropic additive cache billing (1.25x write = $3.45 on claude-sonnet-4-5)
      const anthRes = await fetch(`${glassbox.url}/v1/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: 'claude-sonnet-4-5',
          max_tokens: 256,
          messages: [{ role: 'user', content: 'Cache billing check' }],
        }),
      });
      assert.equal(anthRes.status, 200);
      const anthTraceId = anthRes.headers.get('x-glassbox-trace-id');
      const anthTrace = await (await fetch(`${glassbox.url}/api/traces/${anthTraceId}`)).json();
      assert.equal(anthTrace.inputTokens, 1_000_000);
      assert.equal(anthTrace.cachedTokens, 500_000);
      assert.equal(anthTrace.cacheCreationTokens, 400_000);
      assert.equal(anthTrace.costUsd, 3.45);

      // SSRF guard (IPv4-mapped IPv6 + trailing-dot)
      for (const badTarget of [
        'http://[::ffff:169.254.169.254]/latest/meta-data',
        'http://localhost./api/health',
      ]) {
        const ssrfRes = await fetch(`${glassbox.url}/proxy/${badTarget}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        });
        assert.equal(ssrfRes.status, 403);
        const body = await ssrfRes.json();
        assert.equal(body.error.type, 'ssrf_blocked');
      }

      // Auth enforcement on authedGlassbox
      assert.equal((await fetch(`${authedGlassbox.url}/api/traces`)).status, 401);
      assert.equal(
        (await fetch(`${authedGlassbox.url}/api/traces?token=node-secret-token`)).status,
        401,
      );
      assert.equal(
        (await fetch(`${authedGlassbox.url}/api/export?format=jsonl&token=node-secret-token`))
          .status,
        200,
      );
      assert.equal(
        (
          await fetch(`${authedGlassbox.url}/proxy/http://169.254.169.254/`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{}',
          })
        ).status,
        401,
      );
      assert.equal(
        (
          await fetch(`${authedGlassbox.url}/proxy/http://169.254.169.254/`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-glassbox-token': 'node-secret-token',
            },
            body: '{}',
          })
        ).status,
        403,
      );

      // Interactive In-Flight Breakpoint (pause -> mock resolve)
      await fetch(`${glassbox.url}/api/settings`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          breakpoints: {
            enabled: true,
            timeoutSec: 30,
            rules: [
              {
                id: 'rule_node_bp',
                name: 'Pause node-bp',
                enabled: true,
                provider: 'all',
                agentContains: 'node-bp-agent',
              },
            ],
          },
        }),
      });

      const pausedReq = fetch(`${glassbox.url}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-glassbox-agent': 'node-bp-agent',
        },
        body: JSON.stringify({
          model: 'gpt-4o',
          messages: [{ role: 'user', content: 'Pause me in Node' }],
        }),
      });

      const pending = await waitFor(async () => {
        const d = await (await fetch(`${glassbox.url}/api/breakpoints/pending`)).json();
        return d.pending[0] ?? null;
      });

      const resolveRes = await fetch(
        `${glassbox.url}/api/breakpoints/pending/${pending.id}/resolve`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            action: 'mock',
            mockStatusCode: 200,
            mockBody: {
              id: 'cmpl_node_mock',
              model: 'gpt-4o',
              choices: [
                { index: 0, message: { role: 'assistant', content: 'NODE_BREAKPOINT_MOCK' } },
              ],
            },
          }),
        },
      );
      assert.equal(resolveRes.status, 200);

      const bpRes = await pausedReq;
      assert.equal(bpRes.status, 200);
      assert.equal(bpRes.headers.get('x-glassbox-breakpoint'), 'mocked');
      const bpBody = await bpRes.json();
      assert.equal(bpBody.choices[0].message.content, 'NODE_BREAKPOINT_MOCK');

      await fetch(`${glassbox.url}/api/settings`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ breakpoints: { enabled: false, timeoutSec: 120, rules: [] } }),
      });
    });

    test('3. OTLP gzipped ingest, protobuf 415, auth enforcement, and prompt cache-busting detection', async () => {
      // Unauthenticated OTLP on authedGlassbox -> 401
      const unauthOtlp = await fetch(`${authedGlassbox.url}/v1/traces`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ resourceSpans: [] }),
      });
      assert.equal(unauthOtlp.status, 401);

      // Protobuf rejected with 415
      const protoRes = await fetch(`${glassbox.url}/v1/traces`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-protobuf' },
        body: new Uint8Array([0x0a, 0x00]),
      });
      assert.equal(protoRes.status, 415);

      // Gzipped OTLP ingest
      const nowNs = BigInt(Date.now()) * 1_000_000n;
      const otlpBody = zlib.gzipSync(
        Buffer.from(
          JSON.stringify({
            resourceSpans: [
              {
                resource: {
                  attributes: [{ key: 'service.name', value: { stringValue: 'node-otel-svc' } }],
                },
                scopeSpans: [
                  {
                    spans: [
                      {
                        traceId: '1234567890abcdef1234567890abcdef',
                        spanId: '1122334455667788',
                        name: 'gen_ai.chat',
                        startTimeUnixNano: String(nowNs),
                        endTimeUnixNano: String(nowNs + 150_000_000n),
                        attributes: [
                          { key: 'gen_ai.system', value: { stringValue: 'openai' } },
                          { key: 'gen_ai.request.model', value: { stringValue: 'gpt-5' } },
                          { key: 'gen_ai.prompt', value: { stringValue: 'Email ops@node.test' } },
                          { key: 'gen_ai.completion', value: { stringValue: 'OK' } },
                          { key: 'gen_ai.usage.input_tokens', value: { intValue: 40 } },
                          { key: 'gen_ai.usage.output_tokens', value: { intValue: 10 } },
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          }),
          'utf8',
        ),
      );
      const gzipRes = await fetch(`${glassbox.url}/v1/traces`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-encoding': 'gzip',
        },
        body: otlpBody,
      });
      assert.equal(gzipRes.status, 200);
      const gzipJson = await gzipRes.json();
      assert.equal(gzipJson.ingestedSpans, 1);

      const wfOtlp = await (
        await fetch(`${glassbox.url}/api/sessions/otel_1234567890ab`)
      ).json();
      assert.equal(wfOtlp.spans.length, 1);
      const storedOtlp = await (
        await fetch(`${glassbox.url}/api/traces/${wfOtlp.spans[0].traceId}`)
      ).json();
      assert.ok(storedOtlp.redactionCount >= 1);
      assert.ok(!JSON.stringify(storedOtlp.messages).includes('ops@node.test'));

      // Cache-busting detection: unit tool_schema_order + live 2-turn timestamp break
      const seedTrace = createDemoSeedData().traces[0];
      const tool1 = { name: 'alpha', description: 'Alpha tool for querying database records.', parameters: {} };
      const tool2 = { name: 'beta', description: 'Beta tool for reading metric dashboards.', parameters: {} };
      const sysLong = 'You are an SRE assistant with strict runbook compliance rules. '.repeat(4);
      const reorderBreak = analyzePromptCacheBreak(
        { ...seedTrace, id: 'n1', provider: 'openai', model: 'gpt-4o', status: 'ok', systemPrompt: sysLong, tools: [tool1, tool2], messages: [] },
        { ...seedTrace, id: 'n2', provider: 'openai', model: 'gpt-4o', status: 'ok', systemPrompt: sysLong, tools: [tool2, tool1], messages: [] },
      );
      assert.equal(reorderBreak?.brokeCache, true);
      assert.equal(reorderBreak?.suspectedPattern, 'tool_schema_order');

      const sessionId = 'sess_node_cache_bust';
      await fetch(`${glassbox.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-glassbox-session': sessionId },
        body: JSON.stringify({
          model: 'gpt-4o',
          messages: [
            { role: 'system', content: `${sysLong}\nTimestamp: 2026-12-07T00:01:00Z\nBe concise.` },
            { role: 'user', content: 'Turn 1' },
          ],
        }),
      });
      await fetch(`${glassbox.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-glassbox-session': sessionId },
        body: JSON.stringify({
          model: 'gpt-4o',
          messages: [
            { role: 'system', content: `${sysLong}\nTimestamp: 2026-12-07T00:02:00Z\nBe concise.` },
            { role: 'user', content: 'Turn 2' },
          ],
        }),
      });
      const wfCache = await (await fetch(`${glassbox.url}/api/sessions/${sessionId}`)).json();
      assert.ok(wfCache.cacheHealth && wfCache.cacheHealth.brokenCount >= 1);
    });

    test('4. Node CLI commands (--version, doctor, eval --format markdown)', () => {
      const versionOut = execFileSync(process.execPath, [cliEntry, '--version'], {
        cwd: repoRoot,
        encoding: 'utf8',
      }).trim();
      assert.ok(versionOut.includes('glassbox-dev'));
      assert.ok(versionOut.includes(GLASSBOX_VERSION));

      const doctorOut = execFileSync(process.execPath, [cliEntry, 'doctor'], {
        cwd: repoRoot,
        encoding: 'utf8',
      });
      assert.ok(doctorOut.includes('Node v'));
      assert.ok(doctorOut.includes('SQLite Engine'));
      assert.ok(doctorOut.includes('Native zero-addon driver ready'));
      assert.ok(doctorOut.includes('SQLite FTS5'));

      const evalOut = execFileSync(
        process.execPath,
        [cliEntry, 'eval', 'examples/eval-suite.json', '--format', 'markdown'],
        {
          cwd: repoRoot,
          encoding: 'utf8',
        },
      );
      assert.ok(evalOut.includes('# Eval Report:'));
      assert.ok(evalOut.includes('| Case | Status |'));
    });

    test('5. Phase 3 under Node 22+: Response-side breakpoint mutation, Azure & Bedrock proxying, HAR 1.2 & Cassette VCR round-trip', async () => {
      // 5a. Response-side breakpoint mutation (modifiedBody + modifiedStatusCode)
      await fetch(`${glassbox.url}/api/settings`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          breakpoints: {
            enabled: true,
            timeoutSec: 30,
            rules: [
              {
                id: 'rule_node_res_bp',
                name: 'Node response mutation',
                enabled: true,
                phase: 'response',
                provider: 'openai',
                agentContains: 'node-res-bp',
              },
            ],
          },
        }),
      });

      const resBpPromise = fetch(`${glassbox.url}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-glassbox-agent': 'node-res-bp',
        },
        body: JSON.stringify({
          model: 'gpt-4o',
          messages: [{ role: 'user', content: 'Mutate response in Node' }],
        }),
      });

      const pendingResBp = await waitFor(async () => {
        const d = await (await fetch(`${glassbox.url}/api/breakpoints/pending`)).json();
        return d.pending[0] ?? null;
      });
      assert.equal(pendingResBp.phase, 'response');
      assert.equal(pendingResBp.responseStatusCode, 200);

      const resolveResBp = await fetch(
        `${glassbox.url}/api/breakpoints/pending/${pendingResBp.id}/resolve`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            action: 'resume',
            modifiedStatusCode: 202,
            modifiedBody: {
              id: 'cmpl_node_res_edited',
              model: 'gpt-4o',
              choices: [
                { index: 0, message: { role: 'assistant', content: 'NODE_RESPONSE_MUTATED' } },
              ],
              usage: { prompt_tokens: 40, completion_tokens: 10 },
            },
          }),
        },
      );
      assert.equal(resolveResBp.status, 200);

      const mutatedRes = await resBpPromise;
      assert.equal(mutatedRes.status, 202);
      assert.equal(mutatedRes.headers.get('x-glassbox-breakpoint'), 'response-edited');
      const mutatedJson = await mutatedRes.json();
      assert.equal(mutatedJson.choices[0].message.content, 'NODE_RESPONSE_MUTATED');
      const mutatedTrace = await (
        await fetch(`${glassbox.url}/api/traces/${mutatedRes.headers.get('x-glassbox-trace-id')}`)
      ).json();
      assert.equal(mutatedTrace.outputText, 'NODE_RESPONSE_MUTATED');
      assert.ok(mutatedTrace.tags.includes('breakpoint-response-edited'));

      await fetch(`${glassbox.url}/api/settings`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ breakpoints: { enabled: false, timeoutSec: 120, rules: [] } }),
      });

      // 5b. Azure OpenAI proxying (deployment model extraction + api-key scrubbing)
      const azureRes = await fetch(
        `${glassbox.url}/openai/deployments/gpt-4o-prod/chat/completions?api-version=2024-10-21`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'api-key': 'node-azure-secret-key-0123456789abcdef',
          },
          body: JSON.stringify({
            messages: [{ role: 'user', content: 'Azure check in Node' }],
          }),
        },
      );
      assert.equal(azureRes.status, 200);
      const azureTrace = await (
        await fetch(`${glassbox.url}/api/traces/${azureRes.headers.get('x-glassbox-trace-id')}`)
      ).json();
      assert.equal(azureTrace.provider, 'azure');
      assert.equal(azureTrace.model, 'gpt-4o-prod');
      assert.equal(azureTrace.requestHeaders['api-key'], '[REDACTED:HEADER_SECRET]');
      assert.equal(azureTrace.redactionCount, 0);

      // 5c. AWS Bedrock Converse proxying (URL-decoded model + additive 1.25x cache billing)
      const bedrockRes = await fetch(
        `${glassbox.url}/model/us.anthropic.claude-sonnet-4-5-20250929-v1%3A0/converse`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: 'Bearer node-bedrock-secret-token-1234567890',
          },
          body: JSON.stringify({
            system: [{ text: 'Node Bedrock system prompt.' }],
            messages: [{ role: 'user', content: [{ text: 'Inspect AWS fleet' }] }],
            toolConfig: {
              tools: [
                {
                  toolSpec: {
                    name: 'describe_instances',
                    description: 'Describe EC2 instances',
                    inputSchema: {
                      json: { type: 'object', properties: { region: { type: 'string' } } },
                    },
                  },
                },
              ],
            },
          }),
        },
      );
      assert.equal(bedrockRes.status, 200);
      const bedrockTrace = await (
        await fetch(`${glassbox.url}/api/traces/${bedrockRes.headers.get('x-glassbox-trace-id')}`)
      ).json();
      assert.equal(bedrockTrace.provider, 'bedrock');
      assert.equal(bedrockTrace.model, 'us.anthropic.claude-sonnet-4-5-20250929-v1:0');
      assert.equal(bedrockTrace.outputThinking, 'Node Bedrock reasoning step');
      assert.equal(bedrockTrace.outputToolCalls[0].name, 'describe_instances');
      assert.equal(bedrockTrace.inputTokens, 1_000_000);
      assert.equal(bedrockTrace.cachedTokens, 500_000);
      assert.equal(bedrockTrace.cacheCreationTokens, 400_000);
      assert.equal(bedrockTrace.costUsd, 3.45);

      // 5d. HAR 1.2 export (unit + HTTP API)
      const harUnit = JSON.parse(exportTracesToHar(glassbox.store.getAllTraces(50)));
      assert.equal(harUnit.log.version, '1.2');
      assert.equal(harUnit.log.creator.name, 'Glassbox');
      assert.ok(harUnit.log.entries.some((e) => e._glassbox.provider === 'azure'));
      assert.ok(harUnit.log.entries.some((e) => e._glassbox.provider === 'bedrock'));

      const harApiRes = await fetch(`${glassbox.url}/api/export?format=har`);
      assert.equal(harApiRes.status, 200);
      assert.ok((harApiRes.headers.get('content-disposition') || '').includes('glassbox-traces.har'));
      const harApi = await harApiRes.json();
      assert.equal(harApi.log.version, '1.2');
      assert.ok(harApi.log.entries.length >= 3);

      // 5e. Cassette VCR export/import round-trip (API + CLI + strictReplay HIT/404 MISS)
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glassbox-node-v11-'));
      const dbRecPath = path.join(tmpDir, 'rec.db');
      const dbImpPath = path.join(tmpDir, 'imp.db');
      const bundlePath = path.join(tmpDir, 'cassettes.json');
      const harOutPath = path.join(tmpDir, 'traces.har');

      let recServer;
      let impServer;
      try {
        recServer = await startServer({
          port: 0,
          host: '127.0.0.1',
          dbPath: dbRecPath,
          mode: 'record',
        });
        recServer.store.updateSettings({
          upstreams: {
            openai: mockUpstreamUrl,
            anthropic: mockUpstreamUrl,
            gemini: mockUpstreamUrl,
            ollama: 'http://127.0.0.1:11434',
            mcp: mockUpstreamUrl,
            azure: mockUpstreamUrl,
            bedrock: mockUpstreamUrl,
          },
        });

        const vcrPayload = {
          model: 'gpt-4o',
          temperature: 0,
          messages: [{ role: 'user', content: 'Node VCR round-trip prompt' }],
        };
        const recRes = await fetch(`${recServer.url}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(vcrPayload),
        });
        assert.equal(recRes.status, 200);

        const expApiRes = await fetch(`${recServer.url}/api/cassettes/export`);
        assert.equal(expApiRes.status, 200);
        const expBundle = await expApiRes.json();
        assert.equal(expBundle.format, 'glassbox-cassettes');
        assert.equal(expBundle.cassettes.length, 1);

        await recServer.close();
        recServer = undefined;

        // CLI export --format har on Node
        execFileSync(
          process.execPath,
          [cliEntry, 'export', '--format', 'har', '--db', dbRecPath, '--out', harOutPath],
          { cwd: repoRoot, encoding: 'utf8' },
        );
        const cliHar = JSON.parse(fs.readFileSync(harOutPath, 'utf8'));
        assert.equal(cliHar.log.version, '1.2');
        assert.equal(cliHar.log.entries.length, 1);

        // CLI cassettes export + import into brand-new SQLite DB
        execFileSync(
          process.execPath,
          [cliEntry, 'cassettes', 'export', '--db', dbRecPath, '--out', bundlePath],
          { cwd: repoRoot, encoding: 'utf8' },
        );
        const cliImpOut = execFileSync(
          process.execPath,
          [cliEntry, 'cassettes', 'import', bundlePath, '--db', dbImpPath, '--json'],
          { cwd: repoRoot, encoding: 'utf8' },
        );
        const cliImpJson = JSON.parse(cliImpOut);
        assert.equal(cliImpJson.ok, true);
        assert.equal(cliImpJson.importedCount, 1);

        impServer = await startServer({
          port: 0,
          host: '127.0.0.1',
          dbPath: dbImpPath,
          mode: 'replay',
        });
        impServer.store.updateSettings({
          security: { ...impServer.store.getSettings().security, strictReplay: true },
        });

        // Also verify HTTP POST /api/cassettes/import idempotent upsert under Node 22+
        const httpImpRes = await fetch(`${impServer.url}/api/cassettes/import`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(expBundle),
        });
        assert.equal(httpImpRes.status, 200);
        const httpImpJson = await httpImpRes.json();
        assert.equal(httpImpJson.ok, true);
        assert.equal(httpImpJson.importedCount, 1);

        const hitRes = await fetch(`${impServer.url}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(vcrPayload),
        });
        assert.equal(hitRes.status, 200);
        assert.equal(hitRes.headers.get('x-glassbox-cache'), 'HIT');
        const hitTrace = await (
          await fetch(`${impServer.url}/api/traces/${hitRes.headers.get('x-glassbox-trace-id')}`)
        ).json();
        assert.equal(hitTrace.costUsd, 0);

        const missRes = await fetch(`${impServer.url}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            model: 'gpt-4o',
            messages: [{ role: 'user', content: 'Guaranteed Node strict miss' }],
          }),
        });
        assert.equal(missRes.status, 404);
        assert.equal(missRes.headers.get('x-glassbox-cache'), 'MISS');
      } finally {
        if (recServer) await recServer.close().catch(() => {});
        if (impServer) await impServer.close().catch(() => {});
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });
}
