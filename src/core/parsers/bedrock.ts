import type { NormalizedMessage, ToolCall, ToolDefinition } from '../types.js';
import type { ParsedRequest, ParsedResponse } from './openai.js';

function safeJsonParse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function extractBedrockModelFromPath(endpoint: string): string {
  if (!endpoint) return '';
  const converseMatch = endpoint.match(/\/model\/([^/?#]+)\/converse(?:-stream)?(?:[/?#]|$)/i);
  if (converseMatch?.[1]) {
    return safeDecodeURIComponent(converseMatch[1]);
  }
  const fallbackMatch = endpoint.match(/\/model\/([^/?#]+)/i);
  if (fallbackMatch?.[1]) {
    return safeDecodeURIComponent(fallbackMatch[1]);
  }
  return '';
}

function extractErrorMessage(err: unknown): string {
  if (typeof err === 'string') return err;
  if (err && typeof err === 'object') {
    const e = err as Record<string, unknown>;
    if (typeof e.message === 'string' && e.message) return e.message;
    if (typeof e.Message === 'string' && e.Message) return e.Message;
    return JSON.stringify(err);
  }
  return String(err);
}

function extractBedrockReasoningText(reasoningContent: Record<string, unknown>): string {
  if (
    reasoningContent.reasoningText &&
    typeof reasoningContent.reasoningText === 'object'
  ) {
    const rt = reasoningContent.reasoningText as Record<string, unknown>;
    if (typeof rt.text === 'string' && rt.text) {
      return rt.text;
    }
  }
  if (typeof reasoningContent.text === 'string' && reasoningContent.text) {
    return reasoningContent.text;
  }
  if (reasoningContent.redactedContent !== undefined) {
    return '[redacted thinking]';
  }
  return '';
}

function extractToolResultContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((entry) => {
        if (typeof entry === 'string') return entry;
        if (entry && typeof entry === 'object') {
          const e = entry as Record<string, unknown>;
          if (typeof e.text === 'string') return e.text;
          if (e.json !== undefined) return JSON.stringify(e.json);
          if (e.image !== undefined) return '[image]';
          if (e.document !== undefined) return '[document]';
          return JSON.stringify(e);
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return content !== undefined && content !== null ? JSON.stringify(content) : '';
}

function extractBedrockContent(content: unknown): {
  text: string;
  thinking: string;
  toolCalls: ToolCall[];
  toolResults: Array<{ toolCallId: string; content: string }>;
} {
  if (typeof content === 'string') {
    return { text: content, thinking: '', toolCalls: [], toolResults: [] };
  }

  const textParts: string[] = [];
  const thinkingParts: string[] = [];
  const toolCalls: ToolCall[] = [];
  const toolResults: Array<{ toolCallId: string; content: string }> = [];

  if (Array.isArray(content)) {
    for (const block of content) {
      if (typeof block === 'string') {
        textParts.push(block);
        continue;
      }
      if (!block || typeof block !== 'object') continue;
      const b = block as Record<string, unknown>;

      if (typeof b.text === 'string') {
        textParts.push(b.text);
      }
      if (b.reasoningContent && typeof b.reasoningContent === 'object') {
        const thought = extractBedrockReasoningText(
          b.reasoningContent as Record<string, unknown>,
        );
        if (thought) thinkingParts.push(thought);
      }
      if (b.toolUse && typeof b.toolUse === 'object') {
        const tu = b.toolUse as Record<string, unknown>;
        const rawInput = tu.input;
        const args =
          typeof rawInput === 'string' ? rawInput : JSON.stringify(rawInput ?? {});
        toolCalls.push({
          id: String(tu.toolUseId || tu.id || `toolu_${toolCalls.length}`),
          name: String(tu.name || 'unknown'),
          arguments: args,
          parsedArguments:
            typeof rawInput === 'string' ? safeJsonParse(rawInput) : rawInput,
        });
      }
      if (b.toolResult && typeof b.toolResult === 'object') {
        const tr = b.toolResult as Record<string, unknown>;
        toolResults.push({
          toolCallId: String(tr.toolUseId || tr.id || ''),
          content: extractToolResultContent(tr.content),
        });
      }
      if (b.image !== undefined) {
        textParts.push('[image]');
      }
      if (b.document !== undefined) {
        textParts.push('[document]');
      }
    }
  }

  return {
    text: textParts.join('\n'),
    thinking: thinkingParts.join('\n'),
    toolCalls,
    toolResults,
  };
}

export function parseBedrockRequest(body: unknown, endpoint = ''): ParsedRequest {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;

  const pathModel = extractBedrockModelFromPath(endpoint);
  const bodyModel =
    typeof b.modelId === 'string' && b.modelId.trim()
      ? b.modelId.trim()
      : typeof b.model === 'string' && b.model.trim()
        ? b.model.trim()
        : '';
  const model = pathModel || bodyModel || 'bedrock-unknown';

  const inf = (
    b.inferenceConfig && typeof b.inferenceConfig === 'object' ? b.inferenceConfig : {}
  ) as Record<string, unknown>;
  const temperature =
    typeof inf.temperature === 'number'
      ? inf.temperature
      : typeof b.temperature === 'number'
        ? b.temperature
        : null;
  const stream = Boolean(/\/converse-stream(?:[/?#]|$)/i.test(endpoint) || b.stream);

  let systemPrompt = '';
  if (typeof b.system === 'string') {
    systemPrompt = b.system;
  } else if (Array.isArray(b.system)) {
    systemPrompt = b.system
      .map((item) => {
        if (typeof item === 'string') return item;
        if (
          item &&
          typeof item === 'object' &&
          typeof (item as Record<string, unknown>).text === 'string'
        ) {
          return String((item as Record<string, unknown>).text);
        }
        return '';
      })
      .filter(Boolean)
      .join('\n\n');
  }

  const messages: NormalizedMessage[] = [];
  if (Array.isArray(b.messages)) {
    for (const rawMsg of b.messages) {
      if (!rawMsg || typeof rawMsg !== 'object') continue;
      const m = rawMsg as Record<string, unknown>;
      const role: 'user' | 'assistant' = m.role === 'assistant' ? 'assistant' : 'user';
      const extracted = extractBedrockContent(m.content);

      if (extracted.toolResults.length > 0) {
        for (const tr of extracted.toolResults) {
          messages.push({
            role: 'tool',
            content: tr.content,
            toolCallId: tr.toolCallId,
          });
        }
        if (extracted.text || extracted.thinking || extracted.toolCalls.length > 0) {
          messages.push({
            role,
            content: extracted.text,
            thinking: extracted.thinking || undefined,
            toolCalls: extracted.toolCalls.length > 0 ? extracted.toolCalls : undefined,
          });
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
  const toolConfig = (
    b.toolConfig && typeof b.toolConfig === 'object' ? b.toolConfig : {}
  ) as Record<string, unknown>;
  if (Array.isArray(toolConfig.tools)) {
    for (const rawTool of toolConfig.tools) {
      if (!rawTool || typeof rawTool !== 'object') continue;
      const entry = rawTool as Record<string, unknown>;
      if (!entry.toolSpec || typeof entry.toolSpec !== 'object') continue;
      const spec = entry.toolSpec as Record<string, unknown>;
      const inputSchema =
        spec.inputSchema && typeof spec.inputSchema === 'object'
          ? (spec.inputSchema as Record<string, unknown>)
          : undefined;
      tools.push({
        name: String(spec.name || 'tool'),
        description: typeof spec.description === 'string' ? spec.description : undefined,
        parameters:
          inputSchema && 'json' in inputSchema ? inputSchema.json : inputSchema,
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

export function parseBedrockResponse(body: unknown): ParsedResponse {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const model =
    typeof b.modelId === 'string'
      ? b.modelId
      : typeof b.model === 'string'
        ? b.model
        : undefined;

  if (
    !b.output &&
    (b.error !== undefined ||
      (typeof b.message === 'string' && b.message.length > 0) ||
      (typeof b.Message === 'string' && b.Message.length > 0))
  ) {
    const errorMessage =
      b.error !== undefined
        ? extractErrorMessage(b.error)
        : typeof b.message === 'string' && b.message
          ? b.message
          : String(b.Message);
    return {
      model,
      outputText: '',
      outputThinking: '',
      outputToolCalls: [],
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      cacheCreationTokens: 0,
      errorMessage,
    };
  }

  const output = (b.output && typeof b.output === 'object' ? b.output : {}) as Record<
    string,
    unknown
  >;
  const msg = (
    output.message && typeof output.message === 'object' ? output.message : {}
  ) as Record<string, unknown>;
  const extracted = extractBedrockContent(msg.content);

  const usage = (b.usage && typeof b.usage === 'object' ? b.usage : {}) as Record<
    string,
    unknown
  >;
  const rawInputTokens = Number(usage.inputTokens ?? usage.input_tokens ?? 0) || 0;
  const outputTokens = Number(usage.outputTokens ?? usage.output_tokens ?? 0) || 0;
  const cachedTokens =
    Number(usage.cacheReadInputTokens ?? usage.cache_read_input_tokens ?? 0) || 0;
  const cacheCreationTokens =
    Number(usage.cacheWriteInputTokens ?? usage.cache_write_input_tokens ?? 0) || 0;
  const inputTokens = rawInputTokens + cachedTokens + cacheCreationTokens;

  const stopReason = typeof b.stopReason === 'string' ? b.stopReason : undefined;

  return {
    model,
    outputText: extracted.text,
    outputThinking: extracted.thinking,
    outputToolCalls: extracted.toolCalls,
    inputTokens,
    outputTokens,
    cachedTokens,
    cacheCreationTokens,
    ...(stopReason ? { stopReason } : {}),
    errorMessage: null,
  };
}

const BEDROCK_STREAM_ERROR_KEYS = [
  'internalServerException',
  'modelStreamErrorException',
  'throttlingException',
  'validationException',
  'serviceUnavailableException',
  'error',
] as const;

export function parseBedrockSSE(raw: string): ParsedResponse {
  let model: string | undefined;
  let outputText = '';
  let outputThinking = '';
  let rawInputTokens = 0;
  let outputTokens = 0;
  let cachedTokens = 0;
  let cacheCreationTokens = 0;
  let stopReason: string | undefined;
  let errorMessage: string | null = null;
  let sawStreamFrame = false;

  const blockTools = new Map<number, { id: string; name: string; jsonBuf: string }>();

  const applyUsage = (u: Record<string, unknown>): void => {
    const inTok = Number(u.inputTokens ?? u.input_tokens);
    if (Number.isFinite(inTok) && inTok > 0) rawInputTokens = inTok;
    const outTok = Number(u.outputTokens ?? u.output_tokens);
    if (Number.isFinite(outTok) && outTok > 0) outputTokens = outTok;
    const cacheRead = Number(u.cacheReadInputTokens ?? u.cache_read_input_tokens);
    if (Number.isFinite(cacheRead) && cacheRead > 0) cachedTokens = cacheRead;
    const cacheWrite = Number(u.cacheWriteInputTokens ?? u.cache_write_input_tokens);
    if (Number.isFinite(cacheWrite) && cacheWrite > 0) cacheCreationTokens = cacheWrite;
  };

  const processEvent = (ev: Record<string, unknown>, eventHint: string): void => {
    if (typeof ev.modelId === 'string') model = ev.modelId;
    else if (typeof ev.model === 'string') model = ev.model;

    for (const errKey of BEDROCK_STREAM_ERROR_KEYS) {
      if (ev[errKey] !== undefined) {
        sawStreamFrame = true;
        errorMessage = extractErrorMessage(ev[errKey]);
      }
    }
    if (
      !errorMessage &&
      (eventHint === 'error' || eventHint.toLowerCase().includes('exception'))
    ) {
      sawStreamFrame = true;
      errorMessage = extractErrorMessage(ev);
    }

    const cbs = (
      ev.contentBlockStart && typeof ev.contentBlockStart === 'object'
        ? ev.contentBlockStart
        : eventHint === 'contentBlockStart' || (ev.start && typeof ev.start === 'object')
          ? ev
          : null
    ) as Record<string, unknown> | null;
    if (cbs && cbs.start && typeof cbs.start === 'object') {
      sawStreamFrame = true;
      const idx = typeof cbs.contentBlockIndex === 'number' ? cbs.contentBlockIndex : 0;
      const start = cbs.start as Record<string, unknown>;
      if (start.toolUse && typeof start.toolUse === 'object') {
        const tu = start.toolUse as Record<string, unknown>;
        blockTools.set(idx, {
          id: String(tu.toolUseId || tu.id || `toolu_${idx}`),
          name: String(tu.name || 'tool'),
          jsonBuf: '',
        });
      }
    }

    const cbd = (
      ev.contentBlockDelta && typeof ev.contentBlockDelta === 'object'
        ? ev.contentBlockDelta
        : eventHint === 'contentBlockDelta' || (ev.delta && typeof ev.delta === 'object')
          ? ev
          : null
    ) as Record<string, unknown> | null;
    if (cbd && cbd.delta && typeof cbd.delta === 'object') {
      sawStreamFrame = true;
      const idx = typeof cbd.contentBlockIndex === 'number' ? cbd.contentBlockIndex : 0;
      const delta = cbd.delta as Record<string, unknown>;
      if (typeof delta.text === 'string') {
        outputText += delta.text;
      }
      if (delta.reasoningContent && typeof delta.reasoningContent === 'object') {
        const thought = extractBedrockReasoningText(
          delta.reasoningContent as Record<string, unknown>,
        );
        if (thought) outputThinking += thought;
      }
      if (delta.toolUse && typeof delta.toolUse === 'object') {
        const tu = delta.toolUse as Record<string, unknown>;
        const entry = blockTools.get(idx) ?? {
          id: String(tu.toolUseId || tu.id || `toolu_${idx}`),
          name: String(tu.name || 'tool'),
          jsonBuf: '',
        };
        if (typeof tu.input === 'string') {
          entry.jsonBuf += tu.input;
        } else if (tu.input && typeof tu.input === 'object') {
          entry.jsonBuf = JSON.stringify(tu.input);
        }
        blockTools.set(idx, entry);
      }
    }

    const ms = (
      ev.messageStop && typeof ev.messageStop === 'object'
        ? ev.messageStop
        : eventHint === 'messageStop'
          ? ev
          : null
    ) as Record<string, unknown> | null;
    if (ms && typeof ms.stopReason === 'string') {
      sawStreamFrame = true;
      stopReason = ms.stopReason;
    } else if (!ms && !ev.output && typeof ev.stopReason === 'string') {
      sawStreamFrame = true;
      stopReason = ev.stopReason;
    }

    const meta = (
      ev.metadata && typeof ev.metadata === 'object'
        ? ev.metadata
        : eventHint === 'metadata'
          ? ev
          : null
    ) as Record<string, unknown> | null;
    if (meta && meta.usage && typeof meta.usage === 'object') {
      sawStreamFrame = true;
      applyUsage(meta.usage as Record<string, unknown>);
    } else if (!meta && !ev.output && ev.usage && typeof ev.usage === 'object') {
      sawStreamFrame = true;
      applyUsage(ev.usage as Record<string, unknown>);
    }
  };

  let currentEvent = '';
  const lines = raw.split(/\r?\n/);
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
    const payload = trimmed.startsWith('data:') ? trimmed.slice(5).trim() : trimmed;
    if (!payload || payload === '[DONE]' || !payload.startsWith('{')) continue;

    try {
      const parsed: unknown = JSON.parse(payload);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        processEvent(parsed as Record<string, unknown>, currentEvent);
      }
    } catch {
      // Skip non-JSON / binary event-stream framing noise gracefully
    }
  }

  if (!sawStreamFrame && !errorMessage) {
    const trimmed = raw.trim();
    if (trimmed.startsWith('{')) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const obj = parsed as Record<string, unknown>;
          if (obj.output || obj.message || obj.Message || obj.error) {
            return parseBedrockResponse(obj);
          }
        }
      } catch {
        // Ignore non-JSON payload
      }
    }
  }

  const outputToolCalls: ToolCall[] = Array.from(blockTools.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, t]) => {
      const args = t.jsonBuf || '{}';
      return {
        id: t.id,
        name: t.name,
        arguments: args,
        parsedArguments: safeJsonParse(args),
      };
    });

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
