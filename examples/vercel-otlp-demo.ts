/**
 * Example: Native OpenTelemetry OTLP/HTTP JSON ingestion (`POST /v1/traces`).
 *
 * Requires ZERO API keys — sends a realistic multi-span Vercel AI SDK (`ai.*`) +
 * OpenTelemetry GenAI (`gen_ai.*`) trace tree straight into Glassbox and prints
 * the reconstructed parent-child Execution DAG waterfall.
 *
 * Run:
 *   1. glassbox start
 *   2. bun examples/vercel-otlp-demo.ts
 *      (or: node examples/vercel-otlp-demo.ts)
 */
const GLASSBOX_URL = (process.env.GLASSBOX_URL || 'http://127.0.0.1:4318').replace(/\/+$/, '');
const traceHex = `${Date.now().toString(16).padStart(12, '0')}a1b2c3d4e5f60718293a`;
const sessionId = `otel_${traceHex.slice(0, 12)}`;
const nowNs = BigInt(Date.now()) * 1_000_000n;

const otlpPayload = {
  resourceSpans: [
    {
      resource: {
        attributes: [
          { key: 'service.name', value: { stringValue: 'vercel-checkout-assistant' } },
          { key: 'deployment.environment', value: { stringValue: 'local-dev' } },
        ],
      },
      scopeSpans: [
        {
          scope: { name: 'ai', version: '4.2.0' },
          spans: [
            {
              traceId: traceHex,
              spanId: '1000000000000001',
              name: 'ai.generateText',
              startTimeUnixNano: String(nowNs),
              endTimeUnixNano: String(nowNs + 620_000_000n),
              attributes: [
                { key: 'ai.model.provider', value: { stringValue: 'openai' } },
                { key: 'ai.model.id', value: { stringValue: 'gpt-4.1-mini' } },
                { key: 'ai.telemetry.functionId', value: { stringValue: 'refund-orchestrator' } },
                { key: 'ai.prompt.system', value: { stringValue: 'Verify order eligibility before issuing refunds.' } },
                { key: 'ai.prompt', value: { stringValue: 'Customer asks for a refund on order #ORD-8821.' } },
                { key: 'ai.response.text', value: { stringValue: 'Calling lookup_order for #ORD-8821.' } },
                { key: 'ai.usage.promptTokens', value: { intValue: 185 } },
                { key: 'ai.usage.completionTokens', value: { intValue: 28 } },
                { key: 'ai.response.msToFirstChunk', value: { intValue: 140 } },
              ],
            },
            {
              traceId: traceHex,
              spanId: '1000000000000002',
              parentSpanId: '1000000000000001',
              name: 'ai.toolCall',
              startTimeUnixNano: String(nowNs + 640_000_000n),
              endTimeUnixNano: String(nowNs + 780_000_000n),
              attributes: [
                { key: 'ai.toolCall.id', value: { stringValue: 'call_ord_8821' } },
                { key: 'ai.toolCall.name', value: { stringValue: 'lookup_order' } },
                { key: 'ai.toolCall.args', value: { stringValue: '{"orderId":"ORD-8821"}' } },
                { key: 'ai.toolCall.result', value: { stringValue: '{"eligible":true,"amountUsd":49.00}' } },
              ],
            },
            {
              traceId: traceHex,
              spanId: '1000000000000003',
              parentSpanId: '1000000000000001',
              name: 'gen_ai.chat',
              startTimeUnixNano: String(nowNs + 800_000_000n),
              endTimeUnixNano: String(nowNs + 1_340_000_000n),
              attributes: [
                { key: 'gen_ai.system', value: { stringValue: 'anthropic' } },
                { key: 'gen_ai.request.model', value: { stringValue: 'claude-sonnet-4-5' } },
                { key: 'gen_ai.agent.name', value: { stringValue: 'refund-responder' } },
                { key: 'gen_ai.prompt', value: { stringValue: 'Draft refund confirmation for $49.00 order #ORD-8821.' } },
                { key: 'gen_ai.completion', value: { stringValue: 'Your $49.00 refund for order #ORD-8821 has been approved.' } },
                { key: 'gen_ai.usage.input_tokens', value: { intValue: 260 } },
                { key: 'gen_ai.usage.output_tokens', value: { intValue: 54 } },
              ],
            },
          ],
        },
      ],
    },
  ],
};

const ingestRes = await fetch(`${GLASSBOX_URL}/v1/traces`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(otlpPayload),
});

if (!ingestRes.ok) {
  console.error(`OTLP ingest failed: HTTP ${ingestRes.status} ${await ingestRes.text()}`);
  process.exit(1);
}

const ingestJson = (await ingestRes.json()) as { ingestedSpans: number };
console.log(`Ingested ${ingestJson.ingestedSpans} OTLP spans into session ${sessionId}`);

const wfRes = await fetch(`${GLASSBOX_URL}/api/sessions/${encodeURIComponent(sessionId)}`);
if (wfRes.ok) {
  const wf = (await wfRes.json()) as {
    spans: Array<{
      traceId: string;
      parentTraceId: string | null;
      model: string;
      durationMs: number;
      costUsd: number;
    }>;
  };
  console.log('\nReconstructed Execution DAG Spans:');
  for (const s of wf.spans) {
    const indent = s.parentTraceId ? '  └─ ' : '● ';
    console.log(`${indent}${s.traceId} [${s.model}] ${s.durationMs}ms · $${s.costUsd.toFixed(5)}`);
  }
  console.log(`\nInspect the Execution DAG in Studio: ${GLASSBOX_URL}`);
}
