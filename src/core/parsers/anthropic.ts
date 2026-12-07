import type { NormalizedMessage, ToolCall, ToolDefinition } from '../types.js';
import type { ParsedRequest, ParsedResponse } from './openai.js';

function safeJsonParse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function extractAnthropicText(content: unknown): {
  text: string;
  thinking: string;
  toolCalls: ToolCall[];
  toolResults: Array<{ toolCallId: string; content: string }>;
} {
  let text = '';
  let thinking = '';
  const toolCalls: ToolCall[] = [];
  const toolResults: Array<{ toolCallId: string; content: string }> = [];

  if (typeof content === 'string') {
    return { text: content, thinking: '', toolCalls: [], toolResults: [] };
  }

  if (Array.isArray(content)) {
    const textParts: string[] = [];
    const thinkingParts: string[] = [];

    for (const block of content) {
      if (typeof block === 'string') {
        textParts.push(block);
        continue;
      }
      if (!block || typeof block !== 'object') continue;
      const b = block as Record<string, unknown>;
      if (b.type === 'text' && typeof b.text === 'string') {
        textParts.push(b.text);
      } else if (b.type === 'thinking' && typeof b.thinking === 'string') {
        thinkingParts.push(b.thinking);
      } else if (b.type === 'redacted_thinking') {
        thinkingParts.push('[redacted thinking]');
      } else if (b.type === 'tool_use') {
        const args = typeof b.input === 'string' ? b.input : JSON.stringify(b.input ?? {});
        toolCalls.push({
          id: String(b.id || `toolu_${toolCalls.length}`),
          name: String(b.name || 'unknown'),
          arguments: args,
          parsedArguments: typeof b.input === 'string' ? safeJsonParse(b.input) : b.input,
        });
      } else if (b.type === 'tool_result') {
        const resultContent =
          typeof b.content === 'string'
            ? b.content
            : Array.isArray(b.content)
              ? b.content
                  .map((c) =>
                    c && typeof c === 'object' && typeof (c as Record<string, unknown>).text === 'string'
                      ? String((c as Record<string, unknown>).text)
                      : JSON.stringify(c),
                  )
                  .join('\n')
              : JSON.stringify(b.content ?? '');
        toolResults.push({
          toolCallId: String(b.tool_use_id || ''),
          content: resultContent,
        });
      } else if (b.type === 'image') {
        textParts.push('[image]');
      }
    }

    text = textParts.join('\n');
    thinking = thinkingParts.join('\n');
  }

  return { text, thinking, toolCalls, toolResults };
}

export function parseAnthropicRequest(body: unknown): ParsedRequest {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const model = typeof b.model === 'string' ? b.model : 'claude-3-7-sonnet';
  const temperature = typeof b.temperature === 'number' ? b.temperature : null;
  const stream = Boolean(b.stream);

  let systemPrompt = '';
  if (typeof b.system === 'string') {
    systemPrompt = b.system;
  } else if (Array.isArray(b.system)) {
    systemPrompt = b.system
      .map((item) =>
        item && typeof item === 'object' && typeof (item as Record<string, unknown>).text === 'string'
          ? String((item as Record<string, unknown>).text)
          : '',
      )
      .filter(Boolean)
      .join('\n\n');
  }

  const messages: NormalizedMessage[] = [];
  if (Array.isArray(b.messages)) {
    for (const rawMsg of b.messages) {
      if (!rawMsg || typeof rawMsg !== 'object') continue;
      const m = rawMsg as Record<string, unknown>;
      const role = m.role === 'assistant' ? 'assistant' : 'user';
      const extracted = extractAnthropicText(m.content);

      if (extracted.toolResults.length > 0) {
        for (const tr of extracted.toolResults) {
          messages.push({
            role: 'tool',
            content: tr.content,
            toolCallId: tr.toolCallId,
          });
        }
        if (extracted.text) {
          messages.push({ role, content: extracted.text });
        }
      } else {
        messages.push({
          role,
          content: extracted.text,
          thinking: extracted.thinking || undefined,
          toolCalls: extracted.toolCalls.length > 0 ? extracted.toolCalls : undefined,
        });
      }
    }
  }

  const tools: ToolDefinition[] = [];
  if (Array.isArray(b.tools)) {
    for (const rawTool of b.tools) {
      if (!rawTool || typeof rawTool !== 'object') continue;
      const t = rawTool as Record<string, unknown>;
      tools.push({
        name: String(t.name || 'tool'),
        description: typeof t.description === 'string' ? t.description : undefined,
        parameters: t.input_schema ?? t.parameters,
      });
    }
  }

  return {
    model,
    systemPrompt,
    messages,
    tools,
    temperature,
    stream,
  };
}

export function parseAnthropicResponse(body: unknown): ParsedResponse {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;

  if (b.type === 'error' || (b.error && typeof b.error === 'object')) {
    const err = (b.error && typeof b.error === 'object' ? b.error : b) as Record<string, unknown>;
    return {
      model: typeof b.model === 'string' ? b.model : undefined,
      outputText: '',
      outputThinking: '',
      outputToolCalls: [],
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      cacheCreationTokens: 0,
      errorMessage: typeof err.message === 'string' ? err.message : JSON.stringify(err),
    };
  }

  const extracted = extractAnthropicText(b.content);
  const usage = (b.usage && typeof b.usage === 'object' ? b.usage : {}) as Record<string, unknown>;
  const rawInputTokens = Number(usage.input_tokens ?? 0) || 0;
  const cachedTokens = Number(usage.cache_read_input_tokens ?? 0) || 0;
  const cacheCreationTokens = Number(usage.cache_creation_input_tokens ?? 0) || 0;
  const inputTokens = rawInputTokens + cachedTokens + cacheCreationTokens;
  const outputTokens = Number(usage.output_tokens ?? 0) || 0;
  const stopReason = typeof b.stop_reason === 'string' ? b.stop_reason : undefined;
  const errorMessage =
    stopReason === 'refusal' && !extracted.text && extracted.toolCalls.length === 0
      ? 'Response refused (stop_reason: refusal)'
      : null;

  return {
    model: typeof b.model === 'string' ? b.model : undefined,
    outputText: extracted.text,
    outputThinking: extracted.thinking,
    outputToolCalls: extracted.toolCalls,
    inputTokens,
    outputTokens,
    cachedTokens,
    cacheCreationTokens,
    ...(stopReason ? { stopReason } : {}),
    errorMessage,
  };
}

export function parseAnthropicSSE(rawStream: string): ParsedResponse {
  let model: string | undefined;
  let outputText = '';
  let outputThinking = '';
  let rawInputTokens = 0;
  let outputTokens = 0;
  let cachedTokens = 0;
  let cacheCreationTokens = 0;
  let stopReason: string | undefined;
  let errorMessage: string | null = null;

  const blockTools = new Map<
    number,
    { id: string; name: string; jsonBuf: string; fallbackInput?: unknown }
  >();

  const applyUsage = (u: Record<string, unknown>) => {
    const inTok = Number(u.input_tokens);
    if (Number.isFinite(inTok) && inTok > 0) rawInputTokens = inTok;
    const outTok = Number(u.output_tokens);
    if (Number.isFinite(outTok) && outTok > 0) outputTokens = outTok;
    const cacheRead = Number(u.cache_read_input_tokens);
    if (Number.isFinite(cacheRead) && cacheRead > 0) cachedTokens = cacheRead;
    const cacheCreate = Number(u.cache_creation_input_tokens);
    if (Number.isFinite(cacheCreate) && cacheCreate > 0) cacheCreationTokens = cacheCreate;
  };

  let currentEvent = '';
  const lines = rawStream.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      currentEvent = '';
      continue;
    }
    if (trimmed.startsWith('event:')) {
      currentEvent = trimmed.slice(6).trim();
      continue;
    }
    if (!trimmed.startsWith('data:')) continue;
    const payload = trimmed.slice(5).trim();
    if (!payload) continue;

    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(payload) as Record<string, unknown>;
    } catch {
      if (currentEvent === 'error') {
        errorMessage = payload;
      }
      continue;
    }

    const type = ev.type;
    if (type === 'error' || currentEvent === 'error' || (ev.error && typeof ev.error === 'object')) {
      const err = (ev.error && typeof ev.error === 'object' ? ev.error : ev) as Record<
        string,
        unknown
      >;
      errorMessage =
        typeof err.message === 'string' && err.message
          ? err.message
          : typeof err.type === 'string' && err.type
            ? err.type
            : JSON.stringify(err);
    } else if (type === 'message_start' && ev.message && typeof ev.message === 'object') {
      const msg = ev.message as Record<string, unknown>;
      if (typeof msg.model === 'string') model = msg.model;
      if (typeof msg.stop_reason === 'string') stopReason = msg.stop_reason;
      if (msg.usage && typeof msg.usage === 'object') {
        applyUsage(msg.usage as Record<string, unknown>);
      }
    } else if (type === 'content_block_start' && ev.content_block && typeof ev.content_block === 'object') {
      const idx = typeof ev.index === 'number' ? ev.index : 0;
      const cb = ev.content_block as Record<string, unknown>;
      if (cb.type === 'tool_use') {
        blockTools.set(idx, {
          id: String(cb.id || `toolu_${idx}`),
          name: String(cb.name || 'tool'),
          jsonBuf: '',
          fallbackInput:
            cb.input && typeof cb.input === 'object' && Object.keys(cb.input as object).length > 0
              ? cb.input
              : undefined,
        });
      } else if (cb.type === 'redacted_thinking') {
        outputThinking += `${outputThinking ? '\n' : ''}[redacted thinking]`;
      } else if (cb.type === 'thinking' && typeof cb.thinking === 'string' && cb.thinking) {
        outputThinking += cb.thinking;
      } else if (cb.type === 'text' && typeof cb.text === 'string' && cb.text) {
        outputText += cb.text;
      }
    } else if (type === 'content_block_delta' && ev.delta && typeof ev.delta === 'object') {
      const idx = typeof ev.index === 'number' ? ev.index : 0;
      const delta = ev.delta as Record<string, unknown>;
      if (delta.type === 'text_delta' && typeof delta.text === 'string') {
        outputText += delta.text;
      } else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
        outputThinking += delta.thinking;
      } else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
        const entry = blockTools.get(idx);
        if (entry) entry.jsonBuf += delta.partial_json;
      }
    } else if (type === 'message_delta') {
      if (ev.delta && typeof ev.delta === 'object') {
        const delta = ev.delta as Record<string, unknown>;
        if (typeof delta.stop_reason === 'string' && delta.stop_reason) {
          stopReason = delta.stop_reason;
        }
      }
      if (ev.usage && typeof ev.usage === 'object') {
        applyUsage(ev.usage as Record<string, unknown>);
      }
    }
  }

  const outputToolCalls: ToolCall[] = Array.from(blockTools.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, t]) => {
      const args = t.jsonBuf || (t.fallbackInput ? JSON.stringify(t.fallbackInput) : '{}');
      return {
        id: t.id,
        name: t.name,
        arguments: args,
        parsedArguments: safeJsonParse(args),
      };
    });

  if (stopReason === 'refusal' && !outputText && outputToolCalls.length === 0 && !errorMessage) {
    errorMessage = 'Response refused (stop_reason: refusal)';
  }

  const inputTokens = rawInputTokens + cachedTokens + cacheCreationTokens;

  return {
    model,
    outputText,
    outputThinking,
    outputToolCalls,
    inputTokens,
    outputTokens,
    cachedTokens,
    cacheCreationTokens,
    ...(stopReason ? { stopReason } : {}),
    errorMessage,
  };
}
