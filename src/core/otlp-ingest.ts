import { randomUUID } from 'node:crypto';
import { calculateCost } from './pricing.js';
import { analyzeContext, estimateTokens } from './tokenizer.js';
import type {
  NormalizedMessage,
  Provider,
  ToolCall,
  TraceRecord,
  TraceStatus,
} from './types.js';

interface OtlpKeyValue {
  key?: string;
  value?: {
    stringValue?: string;
    intValue?: string | number;
    doubleValue?: number;
    boolValue?: boolean;
    arrayValue?: { values?: Array<OtlpKeyValue['value']> };
  };
}

interface OtlpSpan {
  traceId?: string;
  spanId?: string;
  parentSpanId?: string;
  name?: string;
  kind?: number;
  startTimeUnixNano?: string | number;
  endTimeUnixNano?: string | number;
  attributes?: OtlpKeyValue[];
  events?: Array<{
    name?: string;
    timeUnixNano?: string | number;
    attributes?: OtlpKeyValue[];
  }>;
  status?: {
    code?: number;
    message?: string;
  };
}

interface OtlpPayload {
  resourceSpans?: Array<{
    resource?: { attributes?: OtlpKeyValue[] };
    scopeSpans?: Array<{
      scope?: { name?: string; version?: string };
      spans?: OtlpSpan[];
    }>;
  }>;
}

function unwrapAttrValue(v: OtlpKeyValue['value']): unknown {
  if (!v || typeof v !== 'object') return undefined;
  if (v.stringValue !== undefined) return v.stringValue;
  if (v.intValue !== undefined) return Number(v.intValue);
  if (v.doubleValue !== undefined) return Number(v.doubleValue);
  if (v.boolValue !== undefined) return Boolean(v.boolValue);
  if (v.arrayValue?.values) {
    return v.arrayValue.values.map(unwrapAttrValue);
  }
  return undefined;
}

function attrsToMap(attrs?: OtlpKeyValue[]): Record<string, unknown> {
  const map: Record<string, unknown> = {};
  if (!Array.isArray(attrs)) return map;
  for (const item of attrs) {
    if (!item?.key) continue;
    const val = unwrapAttrValue(item.value);
    if (val !== undefined) {
      map[item.key] = val;
    }
  }
  return map;
}

function nanoToMs(nano: string | number | undefined): number {
  if (nano === undefined || nano === null) return Date.now();
  const s = String(nano);
  if (s.length > 13) {
    return Number(BigInt(s) / 1_000_000n);
  }
  const num = Number(s);
  return Number.isFinite(num) ? num : Date.now();
}

function inferOtelProvider(attrs: Record<string, unknown>, model: string): Provider {
  const sys = String(
    attrs['gen_ai.system'] ??
      attrs['ai.model.provider'] ??
      attrs['llm.system'] ??
      attrs['glassbox.provider'] ??
      '',
  ).toLowerCase();

  if (sys.includes('openai')) return 'openai';
  if (sys.includes('anthropic')) return 'anthropic';
  if (sys.includes('google') || sys.includes('gemini') || sys.includes('vertex')) return 'gemini';
  if (sys.includes('ollama')) return 'ollama';
  if (sys.includes('mcp')) return 'mcp';

  const m = model.toLowerCase();
  if (m.startsWith('claude')) return 'anthropic';
  if (m.startsWith('gemini')) return 'gemini';
  if (m.startsWith('gpt-') || /^o[134](-|$)/.test(m)) return 'openai';
  if (m.includes(':')) return 'ollama';
  return 'custom';
}

function parsePromptMessages(raw: unknown): {
  systemPrompt: string;
  messages: NormalizedMessage[];
} {
  let systemPrompt = '';
  const messages: NormalizedMessage[] = [];

  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (!item || typeof item !== 'object') continue;
          const obj = item as Record<string, unknown>;
          const role = String(obj.role || 'user').toLowerCase();
          const content =
            typeof obj.content === 'string'
              ? obj.content
              : JSON.stringify(obj.content ?? '');
          if (role === 'system') {
            systemPrompt = systemPrompt ? `${systemPrompt}\n${content}` : content;
          } else if (role === 'user' || role === 'assistant' || role === 'tool') {
            messages.push({ role, content });
          }
        }
        return { systemPrompt, messages };
      }
    } catch {
      messages.push({ role: 'user', content: raw });
    }
  }

  return { systemPrompt, messages };
}

/**
 * Ingests standard OpenTelemetry OTLP/HTTP JSON (`POST /v1/traces`) carrying
 * `gen_ai.*`, Vercel AI SDK (`ai.*`), OpenInference (`llm.*`), or generic agent spans.
 */
export function parseOtlpTracesPayload(payload: unknown): TraceRecord[] {
  if (!payload || typeof payload !== 'object') return [];
  const otlp = payload as OtlpPayload;
  if (!Array.isArray(otlp.resourceSpans)) return [];

  const traces: TraceRecord[] = [];

  for (const rs of otlp.resourceSpans) {
    const resAttrs = attrsToMap(rs.resource?.attributes);
    const serviceName = String(
      resAttrs['service.name'] ?? resAttrs['glassbox.agent'] ?? 'otel-agent',
    );

    for (const ss of rs.scopeSpans ?? []) {
      const scopeName = ss.scope?.name || 'opentelemetry';
      for (const span of ss.spans ?? []) {
        const attrs = { ...resAttrs, ...attrsToMap(span.attributes) };
        const spanName = span.name || 'otel.span';

        const otelTraceId = span.traceId || randomUUID().replace(/-/g, '');
        const otelSpanId = span.spanId || randomUUID().replace(/-/g, '').slice(0, 16);
        const traceId = `tr_otel_${otelSpanId.slice(0, 16)}`;
        const parentTraceId =
          span.parentSpanId && !/^0+$/.test(span.parentSpanId)
            ? `tr_otel_${span.parentSpanId.slice(0, 16)}`
            : null;
        const sessionId = String(
          attrs['glassbox.session_id'] ??
            attrs['session.id'] ??
            attrs['ai.telemetry.metadata.sessionId'] ??
            `otel_${otelTraceId.slice(0, 12)}`,
        );

        const model = String(
          attrs['gen_ai.response.model'] ??
            attrs['gen_ai.request.model'] ??
            attrs['ai.model.id'] ??
            attrs['llm.model_name'] ??
            (attrs['ai.toolCall.name'] ? `tool:${attrs['ai.toolCall.name']}` : spanName),
        );
        const provider = inferOtelProvider(attrs, model);
        const agentName = String(
          attrs['glassbox.agent'] ??
            attrs['gen_ai.agent.name'] ??
            attrs['ai.telemetry.functionId'] ??
            serviceName,
        );

        const startMs = nanoToMs(span.startTimeUnixNano);
        const endMs = Math.max(startMs + 1, nanoToMs(span.endTimeUnixNano));
        const durationMs = Math.max(1, endMs - startMs);
        const startedAt = new Date(startMs).toISOString();
        const completedAt = new Date(endMs).toISOString();

        // Extract prompt & completion from gen_ai, Vercel AI SDK, OpenInference, or events
        let { systemPrompt, messages } = parsePromptMessages(
          attrs['ai.prompt.messages'] ?? attrs['gen_ai.prompt'] ?? attrs['input.value'],
        );

        if (typeof attrs['gen_ai.system_instructions'] === 'string') {
          systemPrompt = attrs['gen_ai.system_instructions'];
        } else if (typeof attrs['ai.prompt.system'] === 'string') {
          systemPrompt = attrs['ai.prompt.system'];
        }

        // Indexed gen_ai.prompt.{i}.content attributes
        for (let i = 0; i < 20; i++) {
          const content = attrs[`gen_ai.prompt.${i}.content`];
          if (content === undefined) break;
          const role = String(attrs[`gen_ai.prompt.${i}.role`] ?? 'user').toLowerCase();
          if (role === 'system') {
            systemPrompt = systemPrompt ? `${systemPrompt}\n${String(content)}` : String(content);
          } else if (role === 'user' || role === 'assistant' || role === 'tool') {
            messages.push({ role, content: String(content) });
          }
        }

        // Check OTel span events (gen_ai.content.prompt / gen_ai.content.completion)
        let outputText = String(
          attrs['ai.response.text'] ??
            attrs['gen_ai.completion'] ??
            attrs['gen_ai.completion.0.content'] ??
            attrs['output.value'] ??
            attrs['ai.toolCall.result'] ??
            '',
        );

        for (const ev of span.events ?? []) {
          const evAttrs = attrsToMap(ev.attributes);
          if (ev.name === 'gen_ai.content.prompt' && evAttrs['gen_ai.prompt']) {
            messages.push({ role: 'user', content: String(evAttrs['gen_ai.prompt']) });
          }
          if (ev.name === 'gen_ai.content.completion' && evAttrs['gen_ai.completion']) {
            outputText = outputText
              ? `${outputText}\n${String(evAttrs['gen_ai.completion'])}`
              : String(evAttrs['gen_ai.completion']);
          }
        }

        if (messages.length === 0 && attrs['ai.prompt']) {
          messages.push({ role: 'user', content: String(attrs['ai.prompt']) });
        }

        const outputToolCalls: ToolCall[] = [];
        if (attrs['ai.toolCall.name']) {
          const args =
            typeof attrs['ai.toolCall.args'] === 'string'
              ? attrs['ai.toolCall.args']
              : JSON.stringify(attrs['ai.toolCall.args'] ?? {});
          outputToolCalls.push({
            id: String(attrs['ai.toolCall.id'] ?? `tc_${otelSpanId.slice(0, 8)}`),
            name: String(attrs['ai.toolCall.name']),
            arguments: args,
          });
        }

        const inputTokens =
          Number(
            attrs['gen_ai.usage.input_tokens'] ??
              attrs['gen_ai.usage.prompt_tokens'] ??
              attrs['ai.usage.promptTokens'] ??
              attrs['llm.token_count.prompt'] ??
              0,
          ) ||
          estimateTokens(systemPrompt) +
            messages.reduce((sum, m) => sum + estimateTokens(m.content), 0);

        const outputTokens =
          Number(
            attrs['gen_ai.usage.output_tokens'] ??
              attrs['gen_ai.usage.completion_tokens'] ??
              attrs['ai.usage.completionTokens'] ??
              attrs['llm.token_count.completion'] ??
              0,
          ) || estimateTokens(outputText);

        const cachedTokens = Number(
          attrs['gen_ai.usage.cache_read_input_tokens'] ??
            attrs['gen_ai.usage.cached_tokens'] ??
            0,
        );

        const isError = span.status?.code === 2 || Boolean(attrs['error.type']);
        const status: TraceStatus = isError ? 'error' : 'ok';
        const errorMessage = isError
          ? String(span.status?.message || attrs['error.message'] || 'OTLP span error')
          : null;

        const costUsd = calculateCost(model, inputTokens, outputTokens, cachedTokens, provider);
        const analysis = analyzeContext({
          systemPrompt,
          messages,
          tools: [],
          model,
          provider,
          reportedInputTokens: inputTokens,
          costUsd,
          outputText: isError ? undefined : outputText,
          outputToolCallsCount: outputToolCalls.length,
        });

        const temperature =
          attrs['gen_ai.request.temperature'] !== undefined
            ? Number(attrs['gen_ai.request.temperature'])
            : attrs['ai.settings.temperature'] !== undefined
              ? Number(attrs['ai.settings.temperature'])
              : null;

        const ttftMs =
          attrs['ai.response.msToFirstChunk'] !== undefined
            ? Math.round(Number(attrs['ai.response.msToFirstChunk']))
            : null;
        const tps =
          outputTokens > 0
            ? Math.round((outputTokens / (Math.max(40, durationMs) / 1000)) * 10) / 10
            : null;

        traces.push({
          id: traceId,
          sessionId,
          parentTraceId,
          agentName,
          provider,
          model,
          endpoint: `/v1/traces#${spanName}`,
          method: 'OTLP',
          status,
          httpStatus: isError ? 500 : 200,
          streamed: Boolean(attrs['ai.response.msToFirstChunk']),
          cacheHit: cachedTokens > 0,
          chaosInjected: false,
          startedAt,
          completedAt,
          durationMs,
          ttftMs,
          tps,
          inputTokens,
          outputTokens,
          cachedTokens,
          totalTokens: inputTokens + outputTokens,
          costUsd,
          temperature: temperature !== null && Number.isFinite(temperature) ? temperature : null,
          systemPrompt,
          messages,
          tools: [],
          outputText,
          outputThinking: '',
          outputToolCalls,
          contextBreakdown: analysis.breakdown,
          warnings: analysis.warnings,
          redactionCount: 0,
          redactedCategories: [],
          tags: ['otlp', scopeName].filter(Boolean),
          starred: false,
          notes: '',
          requestHeaders: { 'x-otel-scope': scopeName, 'x-otel-trace-id': otelTraceId },
          requestBody: { otlpSpanName: spanName, attributes: attrs },
          responseBody: {
            outputText,
            status: span.status ?? { code: 1 },
            events: span.events ?? [],
          },
          errorMessage,
        });
      }
    }
  }

  return traces;
}
