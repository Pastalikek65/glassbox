import { randomUUID } from 'node:crypto';
import { calculateCost } from './pricing.js';
import { analyzeContext, estimateTokens } from './tokenizer.js';
import type {
  CustomModelPricing,
  NormalizedMessage,
  Provider,
  ToolCall,
  TraceRecord,
  TraceStatus,
} from './types.js';

export interface OtlpIngestOptions {
  customPricing?: Record<string, CustomModelPricing>;
}

interface OtlpKeyValue {
  key?: string;
  value?: {
    stringValue?: string;
    intValue?: string | number;
    doubleValue?: number;
    boolValue?: boolean;
    bytesValue?: string | Uint8Array;
    arrayValue?: { values?: Array<OtlpKeyValue['value']> };
    kvlistValue?: { values?: OtlpKeyValue[] };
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
    code?: number | string;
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

const MAX_INDEXED_MESSAGES = 1000;
const MAX_SAFE_DATE_MS = 8.64e15;

function safeJsonParse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function makeToolCall(id: string, name: string, rawArgs: unknown): ToolCall {
  if (typeof rawArgs === 'string') {
    const argsStr = rawArgs || '{}';
    return {
      id,
      name,
      arguments: argsStr,
      parsedArguments: safeJsonParse(argsStr),
    };
  }
  const obj = rawArgs ?? {};
  return {
    id,
    name,
    arguments: JSON.stringify(obj),
    parsedArguments: obj,
  };
}

function unwrapAttrValue(v: OtlpKeyValue['value']): unknown {
  if (!v || typeof v !== 'object') return undefined;
  if (v.stringValue !== undefined) return v.stringValue;
  if (v.intValue !== undefined) return Number(v.intValue);
  if (v.doubleValue !== undefined) return Number(v.doubleValue);
  if (v.boolValue !== undefined) return Boolean(v.boolValue);
  if (v.bytesValue !== undefined) {
    if (typeof v.bytesValue === 'string') return v.bytesValue;
    if (v.bytesValue instanceof Uint8Array || Buffer.isBuffer(v.bytesValue)) {
      return Buffer.from(v.bytesValue).toString('base64');
    }
    return String(v.bytesValue);
  }
  if (v.arrayValue && Array.isArray(v.arrayValue.values)) {
    return v.arrayValue.values.map(unwrapAttrValue);
  }
  if (v.kvlistValue && Array.isArray(v.kvlistValue.values)) {
    const obj: Record<string, unknown> = {};
    for (const kv of v.kvlistValue.values) {
      if (!kv?.key) continue;
      const val = unwrapAttrValue(kv.value);
      if (val !== undefined) {
        obj[kv.key] = val;
      }
    }
    return obj;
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

function isValidDateMs(ms: number): boolean {
  return Number.isFinite(ms) && Math.abs(ms) <= MAX_SAFE_DATE_MS;
}

function nanoToMs(nano: string | number | undefined): number {
  if (nano === undefined || nano === null) return Date.now();
  if (typeof nano === 'number') {
    if (!Number.isFinite(nano)) return Date.now();
    const ms = Math.abs(nano) >= 1e13 ? Math.floor(nano / 1_000_000) : Math.floor(nano);
    return isValidDateMs(ms) ? ms : Date.now();
  }
  if (typeof nano === 'string') {
    const s = nano.trim();
    if (!s) return Date.now();
    if (/^\d+$/.test(s)) {
      if (s.length > 13) {
        try {
          const ms = Number(BigInt(s) / 1_000_000n);
          return isValidDateMs(ms) ? ms : Date.now();
        } catch {
          return Date.now();
        }
      }
      const num = Number(s);
      return isValidDateMs(num) ? Math.floor(num) : Date.now();
    }
    const num = Number(s);
    if (!Number.isFinite(num)) return Date.now();
    const ms = Math.abs(num) >= 1e13 ? Math.floor(num / 1_000_000) : Math.floor(num);
    return isValidDateMs(ms) ? ms : Date.now();
  }
  return Date.now();
}

function inferOtelProvider(attrs: Record<string, unknown>, model: string): Provider {
  const sys = String(
    attrs['gen_ai.system'] ??
      attrs['gen_ai.provider.name'] ??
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

function extractMessagePartsText(parts: unknown[]): {
  text: string;
  thinking: string;
  toolCalls: ToolCall[];
  toolResponseId?: string;
} {
  const texts: string[] = [];
  const thinkings: string[] = [];
  const toolCalls: ToolCall[] = [];
  let toolResponseId: string | undefined;

  for (const part of parts) {
    if (typeof part === 'string') {
      texts.push(part);
      continue;
    }
    if (!part || typeof part !== 'object') continue;
    const p = part as Record<string, unknown>;
    const pType = typeof p.type === 'string' ? p.type : '';
    if (pType === 'reasoning' || pType === 'thinking') {
      const t = p.content ?? p.thinking ?? p.text;
      if (typeof t === 'string' && t) thinkings.push(t);
    } else if (pType === 'tool_call' || pType === 'tool_use') {
      const callId = String(p.id ?? p.call_id ?? `tc_${toolCalls.length}`);
      const name = String(p.name ?? 'unknown_tool');
      toolCalls.push(makeToolCall(callId, name, p.arguments ?? p.input ?? {}));
    } else if (pType === 'tool_call_response' || pType === 'tool_result') {
      if (typeof p.id === 'string') toolResponseId = p.id;
      else if (typeof p.tool_use_id === 'string') toolResponseId = p.tool_use_id;
      const resp = p.response ?? p.result ?? p.content;
      if (typeof resp === 'string') texts.push(resp);
      else if (resp !== undefined) texts.push(JSON.stringify(resp));
    } else if (typeof p.text === 'string') {
      texts.push(p.text);
    } else if (typeof p.content === 'string') {
      texts.push(p.content);
    }
  }

  return {
    text: texts.join('\n'),
    thinking: thinkings.join('\n'),
    toolCalls,
    toolResponseId,
  };
}

function extractSystemInstructions(raw: unknown): string {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('[')) {
      const parsed = safeJsonParse(trimmed);
      if (Array.isArray(parsed)) {
        const extracted = extractMessagePartsText(parsed).text;
        if (extracted) return extracted;
      }
    }
    return raw;
  }
  if (Array.isArray(raw)) {
    return extractMessagePartsText(raw).text;
  }
  return '';
}

function parseOpenAiStyleToolCalls(rawToolCalls: unknown): ToolCall[] {
  if (!Array.isArray(rawToolCalls)) return [];
  const out: ToolCall[] = [];
  for (let i = 0; i < rawToolCalls.length; i++) {
    const tc = rawToolCalls[i];
    if (!tc || typeof tc !== 'object') continue;
    const t = tc as Record<string, unknown>;
    const fn = (t.function && typeof t.function === 'object'
      ? t.function
      : {}) as Record<string, unknown>;
    const id = String(t.id ?? t.toolCallId ?? `tc_${i}`);
    const name = String(fn.name ?? t.name ?? t.toolName ?? 'unknown_tool');
    const rawArgs = fn.arguments ?? t.arguments ?? t.args ?? t.input ?? {};
    out.push(makeToolCall(id, name, rawArgs));
  }
  return out;
}

function parsePromptMessages(raw: unknown): {
  systemPrompt: string;
  messages: NormalizedMessage[];
} {
  let systemPrompt = '';
  const messages: NormalizedMessage[] = [];

  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    if (!raw.trim()) return { systemPrompt, messages };
    try {
      parsed = JSON.parse(raw);
    } catch {
      messages.push({ role: 'user', content: raw });
      return { systemPrompt, messages };
    }
  }

  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const role = String(obj.role || 'user').toLowerCase();

      let content = '';
      let thinking = '';
      let toolCalls: ToolCall[] = [];
      let toolCallId =
        typeof obj.tool_call_id === 'string'
          ? obj.tool_call_id
          : typeof obj.toolCallId === 'string'
            ? obj.toolCallId
            : undefined;

      if (Array.isArray(obj.parts)) {
        const extracted = extractMessagePartsText(obj.parts);
        content = extracted.text;
        thinking = extracted.thinking;
        toolCalls = extracted.toolCalls;
        if (!toolCallId && extracted.toolResponseId) {
          toolCallId = extracted.toolResponseId;
        }
      } else if (typeof obj.content === 'string') {
        content = obj.content;
      } else if (Array.isArray(obj.content)) {
        const extracted = extractMessagePartsText(obj.content);
        content = extracted.text;
        thinking = extracted.thinking;
        toolCalls = extracted.toolCalls;
        if (!toolCallId && extracted.toolResponseId) {
          toolCallId = extracted.toolResponseId;
        }
      } else if (obj.content !== undefined) {
        content = JSON.stringify(obj.content);
      }

      if (Array.isArray(obj.tool_calls)) {
        toolCalls = [...toolCalls, ...parseOpenAiStyleToolCalls(obj.tool_calls)];
      }

      if (role === 'system' || role === 'developer') {
        if (content) systemPrompt = systemPrompt ? `${systemPrompt}\n${content}` : content;
      } else if (role === 'user' || role === 'assistant' || role === 'tool') {
        messages.push({
          role,
          content,
          name: typeof obj.name === 'string' ? obj.name : undefined,
          toolCallId,
          toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
          thinking: thinking || undefined,
        });
      }
    }
    return { systemPrompt, messages };
  }

  if (typeof raw === 'string' && raw.trim()) {
    messages.push({ role: 'user', content: raw });
  }

  return { systemPrompt, messages };
}

function parseOtelOutputMessages(raw: unknown): {
  text: string;
  thinking: string;
  toolCalls: ToolCall[];
} {
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    if (!raw.trim()) return { text: '', thinking: '', toolCalls: [] };
    parsed = safeJsonParse(raw);
    if (parsed === undefined) {
      return { text: raw, thinking: '', toolCalls: [] };
    }
  }
  if (!Array.isArray(parsed)) {
    return { text: '', thinking: '', toolCalls: [] };
  }

  const texts: string[] = [];
  const thinkings: string[] = [];
  const toolCalls: ToolCall[] = [];

  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    if (Array.isArray(obj.parts)) {
      const extracted = extractMessagePartsText(obj.parts);
      if (extracted.text) texts.push(extracted.text);
      if (extracted.thinking) thinkings.push(extracted.thinking);
      if (extracted.toolCalls.length > 0) toolCalls.push(...extracted.toolCalls);
    } else if (typeof obj.content === 'string') {
      if (obj.content) texts.push(obj.content);
    } else if (Array.isArray(obj.content)) {
      const extracted = extractMessagePartsText(obj.content);
      if (extracted.text) texts.push(extracted.text);
      if (extracted.thinking) thinkings.push(extracted.thinking);
      if (extracted.toolCalls.length > 0) toolCalls.push(...extracted.toolCalls);
    }
    if (Array.isArray(obj.tool_calls)) {
      toolCalls.push(...parseOpenAiStyleToolCalls(obj.tool_calls));
    }
  }

  return {
    text: texts.join('\n'),
    thinking: thinkings.join('\n'),
    toolCalls,
  };
}

/**
 * Ingests standard OpenTelemetry OTLP/HTTP JSON (`POST /v1/traces`) carrying
 * `gen_ai.*`, Vercel AI SDK (`ai.*`), OpenInference (`llm.*`), or generic agent spans.
 */
export function parseOtlpTracesPayload(
  payload: unknown,
  opts?: OtlpIngestOptions,
): TraceRecord[] {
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
            (attrs['ai.toolCall.name']
              ? `tool:${attrs['ai.toolCall.name']}`
              : attrs['gen_ai.tool.name']
                ? `tool:${attrs['gen_ai.tool.name']}`
                : spanName),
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
          attrs['gen_ai.input.messages'] ??
            attrs['ai.prompt.messages'] ??
            attrs['gen_ai.prompt'],
        );

        if (attrs['gen_ai.system_instructions'] !== undefined) {
          const sys = extractSystemInstructions(attrs['gen_ai.system_instructions']);
          if (sys) systemPrompt = sys;
        } else if (typeof attrs['ai.prompt.system'] === 'string') {
          systemPrompt = attrs['ai.prompt.system'];
        }

        // Indexed gen_ai.prompt.{i}.content attributes (no cap of 20; up to MAX_INDEXED_MESSAGES)
        for (let i = 0; i < MAX_INDEXED_MESSAGES; i++) {
          const content = attrs[`gen_ai.prompt.${i}.content`];
          const roleAttr = attrs[`gen_ai.prompt.${i}.role`];
          if (content === undefined && roleAttr === undefined) break;
          const role = String(roleAttr ?? 'user').toLowerCase();
          const contentStr = content !== undefined ? String(content) : '';
          if (role === 'system' || role === 'developer') {
            if (contentStr) {
              systemPrompt = systemPrompt ? `${systemPrompt}\n${contentStr}` : contentStr;
            }
          } else if (role === 'user' || role === 'assistant' || role === 'tool') {
            messages.push({ role, content: contentStr });
          }
        }

        // OpenInference llm.input_messages.{i}.message.role / content
        for (let i = 0; i < MAX_INDEXED_MESSAGES; i++) {
          const prefix = `llm.input_messages.${i}.message`;
          const roleAttr = attrs[`${prefix}.role`];
          const contentAttr = attrs[`${prefix}.content`];
          const contentPart0 = attrs[`${prefix}.contents.0.message_content.text`];
          if (roleAttr === undefined && contentAttr === undefined && contentPart0 === undefined) {
            break;
          }
          const role = String(roleAttr ?? 'user').toLowerCase();
          let contentStr = '';
          if (contentAttr !== undefined) {
            contentStr = String(contentAttr);
          } else if (contentPart0 !== undefined) {
            const parts: string[] = [];
            for (let j = 0; j < MAX_INDEXED_MESSAGES; j++) {
              const partText = attrs[`${prefix}.contents.${j}.message_content.text`];
              if (partText === undefined) break;
              parts.push(String(partText));
            }
            contentStr = parts.join('\n');
          }
          if (role === 'system' || role === 'developer') {
            if (contentStr) {
              systemPrompt = systemPrompt ? `${systemPrompt}\n${contentStr}` : contentStr;
            }
          } else if (role === 'user' || role === 'assistant' || role === 'tool') {
            const toolCallId =
              typeof attrs[`${prefix}.tool_call_id`] === 'string'
                ? String(attrs[`${prefix}.tool_call_id`])
                : undefined;
            const name =
              typeof attrs[`${prefix}.name`] === 'string'
                ? String(attrs[`${prefix}.name`])
                : undefined;
            messages.push({ role, content: contentStr, name, toolCallId });
          }
        }

        // Output messages: new gen_ai.output.messages JSON and OpenInference llm.output_messages.{i}
        const parsedOutputMsgs = parseOtelOutputMessages(attrs['gen_ai.output.messages']);
        let outputThinking = parsedOutputMsgs.thinking;

        const openInfOutputTexts: string[] = [];
        const openInfToolCalls: ToolCall[] = [];
        for (let i = 0; i < MAX_INDEXED_MESSAGES; i++) {
          const msgPrefix = `llm.output_messages.${i}.message`;
          const content = attrs[`${msgPrefix}.content`];
          const role = attrs[`${msgPrefix}.role`];
          const firstTcName =
            attrs[`${msgPrefix}.tool_calls.0.tool_call.function.name`] ??
            attrs[`${msgPrefix}.tool_calls.0.tool_call.id`];
          if (content === undefined && role === undefined && firstTcName === undefined) {
            break;
          }
          if (typeof content === 'string' && content) {
            openInfOutputTexts.push(content);
          }
          for (let j = 0; j < MAX_INDEXED_MESSAGES; j++) {
            const tcPrefix = `${msgPrefix}.tool_calls.${j}.tool_call`;
            const fnName = attrs[`${tcPrefix}.function.name`];
            const fnArgs = attrs[`${tcPrefix}.function.arguments`];
            const tcId = attrs[`${tcPrefix}.id`];
            if (fnName === undefined && fnArgs === undefined && tcId === undefined) break;
            if (fnName !== undefined) {
              openInfToolCalls.push(
                makeToolCall(
                  String(tcId ?? `tc_${otelSpanId.slice(0, 8)}_${i}_${j}`),
                  String(fnName),
                  fnArgs ?? {},
                ),
              );
            }
          }
        }

        // Indexed gen_ai.completion.{i}.content fallback
        const indexedCompletionTexts: string[] = [];
        for (let i = 0; i < MAX_INDEXED_MESSAGES; i++) {
          const comp = attrs[`gen_ai.completion.${i}.content`];
          if (comp === undefined) break;
          if (String(comp)) indexedCompletionTexts.push(String(comp));
        }

        let outputText = '';
        const outputCandidates: unknown[] = [
          attrs['ai.response.text'],
          attrs['gen_ai.completion'],
          indexedCompletionTexts.length > 0 ? indexedCompletionTexts.join('\n') : undefined,
          parsedOutputMsgs.text || undefined,
          openInfOutputTexts.length > 0 ? openInfOutputTexts.join('\n') : undefined,
          attrs['output.value'],
          attrs['ai.toolCall.result'],
        ];
        for (const candidate of outputCandidates) {
          if (candidate !== undefined && candidate !== null && String(candidate) !== '') {
            outputText = String(candidate);
            break;
          }
        }

        // Check OTel span events (gen_ai.content.prompt / gen_ai.content.completion / exception)
        let hasExceptionEvent = false;
        let exceptionMessage: string | null = null;
        for (const ev of span.events ?? []) {
          const evAttrs = attrsToMap(ev.attributes);
          if (ev.name === 'exception') {
            hasExceptionEvent = true;
            const exMsg = evAttrs['exception.message'];
            const exType = evAttrs['exception.type'];
            if (typeof exMsg === 'string' && exMsg) {
              exceptionMessage =
                typeof exType === 'string' && exType ? `${exType}: ${exMsg}` : exMsg;
            } else if (typeof exType === 'string' && exType) {
              exceptionMessage = exType;
            } else if (!exceptionMessage) {
              exceptionMessage = 'Exception recorded on OTLP span';
            }
          }
          if (ev.name === 'gen_ai.content.prompt' && evAttrs['gen_ai.prompt']) {
            messages.push({ role: 'user', content: String(evAttrs['gen_ai.prompt']) });
          }
          if (ev.name === 'gen_ai.content.completion' && evAttrs['gen_ai.completion']) {
            outputText = outputText
              ? `${outputText}\n${String(evAttrs['gen_ai.completion'])}`
              : String(evAttrs['gen_ai.completion']);
          }
        }

        if (messages.length === 0 && !systemPrompt && attrs['input.value'] !== undefined) {
          const fallback = parsePromptMessages(attrs['input.value']);
          if (fallback.systemPrompt) systemPrompt = fallback.systemPrompt;
          if (fallback.messages.length > 0) messages = fallback.messages;
        }

        if (messages.length === 0 && attrs['ai.prompt']) {
          messages.push({ role: 'user', content: String(attrs['ai.prompt']) });
        }

        const outputToolCalls: ToolCall[] = [];
        const seenToolCalls = new Set<string>();
        const pushToolCall = (tc: ToolCall) => {
          const key = `${tc.id}::${tc.name}::${tc.arguments}`;
          if (seenToolCalls.has(key)) return;
          seenToolCalls.add(key);
          outputToolCalls.push(tc);
        };

        // 1. Vercel AI SDK single tool call span attributes
        if (attrs['ai.toolCall.name']) {
          pushToolCall(
            makeToolCall(
              String(attrs['ai.toolCall.id'] ?? `tc_${otelSpanId.slice(0, 8)}`),
              String(attrs['ai.toolCall.name']),
              attrs['ai.toolCall.args'] ?? {},
            ),
          );
        }

        // 2. Vercel AI SDK ai.response.toolCalls (JSON string array or array of {toolCallId, toolName, args})
        const rawVercelToolCalls = attrs['ai.response.toolCalls'];
        if (rawVercelToolCalls !== undefined) {
          const parsedTc =
            typeof rawVercelToolCalls === 'string'
              ? safeJsonParse(rawVercelToolCalls)
              : rawVercelToolCalls;
          if (Array.isArray(parsedTc)) {
            for (let i = 0; i < parsedTc.length; i++) {
              const item = parsedTc[i];
              if (!item || typeof item !== 'object') continue;
              const tc = item as Record<string, unknown>;
              const name = tc.toolName ?? tc.name;
              if (typeof name !== 'string' || !name) continue;
              const id = String(tc.toolCallId ?? tc.id ?? `tc_${otelSpanId.slice(0, 8)}_${i}`);
              pushToolCall(makeToolCall(id, name, tc.args ?? tc.input ?? tc.arguments ?? {}));
            }
          }
        }

        // 3. OTel GenAI tool call attributes
        if (attrs['gen_ai.tool.name']) {
          pushToolCall(
            makeToolCall(
              String(attrs['gen_ai.tool.call.id'] ?? `tc_${otelSpanId.slice(0, 8)}`),
              String(attrs['gen_ai.tool.name']),
              attrs['gen_ai.tool.call.arguments'] ?? attrs['gen_ai.tool.arguments'] ?? {},
            ),
          );
        }

        // 4. OpenInference llm.output_messages.{i}.message.tool_calls.{j}
        for (const tc of openInfToolCalls) {
          pushToolCall(tc);
        }

        // 5. Tool calls from gen_ai.output.messages
        for (const tc of parsedOutputMsgs.toolCalls) {
          pushToolCall(tc);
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

        const cachedTokens =
          Number(
            attrs['gen_ai.usage.cache_read_input_tokens'] ??
              attrs['gen_ai.usage.cached_tokens'] ??
              attrs['llm.token_count.prompt_details.cache_read'] ??
              0,
          ) || 0;

        const cacheCreationTokens =
          Number(attrs['gen_ai.usage.cache_creation_input_tokens'] ?? 0) || 0;

        const isStatusError =
          span.status?.code === 2 ||
          span.status?.code === 'STATUS_CODE_ERROR' ||
          span.status?.code === 'ERROR';
        const isError = isStatusError || hasExceptionEvent || Boolean(attrs['error.type']);
        const status: TraceStatus = isError ? 'error' : 'ok';
        const errorMessage = isError
          ? String(
              span.status?.message ||
                exceptionMessage ||
                attrs['error.message'] ||
                attrs['error.type'] ||
                'OTLP span error',
            )
          : null;

        const costUsd = calculateCost(
          model,
          inputTokens,
          outputTokens,
          cachedTokens,
          provider,
          opts?.customPricing,
          cacheCreationTokens,
        );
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
          cacheHit: false,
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
          outputThinking,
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
