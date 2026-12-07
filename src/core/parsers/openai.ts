import type { NormalizedMessage, ToolCall, ToolDefinition } from '../types.js';

export interface ParsedRequest {
  model: string;
  systemPrompt: string;
  messages: NormalizedMessage[];
  tools: ToolDefinition[];
  temperature: number | null;
  stream: boolean;
}

export interface ParsedResponse {
  model?: string;
  outputText: string;
  outputThinking: string;
  outputToolCalls: ToolCall[];
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheCreationTokens?: number;
  stopReason?: string;
  errorMessage: string | null;
}

function safeJsonParse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function extractTextContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object') {
          const p = part as Record<string, unknown>;
          if (typeof p.text === 'string') return p.text;
          if (typeof p.input_text === 'string') return p.input_text;
          if (typeof p.output_text === 'string') return p.output_text;
          if (typeof p.refusal === 'string') return p.refusal;
          if (p.type === 'image_url' || p.type === 'input_image') return '[image]';
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return content ? JSON.stringify(content) : '';
}

function extractReasoningText(item: Record<string, unknown>): string {
  const parts: string[] = [];
  if (typeof item.summary === 'string' && item.summary) {
    parts.push(item.summary);
  } else if (Array.isArray(item.summary)) {
    for (const s of item.summary) {
      if (typeof s === 'string' && s) {
        parts.push(s);
      } else if (s && typeof s === 'object') {
        const so = s as Record<string, unknown>;
        if (typeof so.text === 'string' && so.text) parts.push(so.text);
        else if (typeof so.summary_text === 'string' && so.summary_text) parts.push(so.summary_text);
      }
    }
  }
  if (typeof item.content === 'string' && item.content) {
    parts.push(item.content);
  } else if (Array.isArray(item.content)) {
    for (const c of item.content) {
      if (typeof c === 'string' && c) {
        parts.push(c);
      } else if (c && typeof c === 'object') {
        const co = c as Record<string, unknown>;
        if (typeof co.text === 'string' && co.text) parts.push(co.text);
        else if (typeof co.reasoning_text === 'string' && co.reasoning_text) parts.push(co.reasoning_text);
      }
    }
  }
  if (typeof item.text === 'string' && item.text) {
    parts.push(item.text);
  }
  return parts.join('\n');
}

function extractErrorMessage(err: unknown): string {
  if (typeof err === 'string') return err;
  if (err && typeof err === 'object') {
    const e = err as Record<string, unknown>;
    if (typeof e.message === 'string' && e.message) return e.message;
    return JSON.stringify(err);
  }
  return String(err);
}

export function parseOpenAIRequest(body: unknown, endpoint = ''): ParsedRequest {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  let model = typeof b.model === 'string' && b.model.trim() ? b.model : '';
  if (!model && endpoint) {
    const azureMatch = endpoint.match(/\/openai\/deployments\/([^/?#]+)\//i);
    if (azureMatch?.[1]) {
      try {
        model = decodeURIComponent(azureMatch[1]);
      } catch {
        model = azureMatch[1];
      }
    }
  }
  if (!model) {
    model = 'unknown';
  }
  const temperature = typeof b.temperature === 'number' ? b.temperature : null;
  const stream = Boolean(b.stream);

  const systemParts: string[] = [];
  const messages: NormalizedMessage[] = [];

  if (typeof b.instructions === 'string' && b.instructions.trim()) {
    systemParts.push(b.instructions.trim());
  }

  // Standard Chat Completions messages[]
  if (Array.isArray(b.messages)) {
    for (const rawMsg of b.messages) {
      if (!rawMsg || typeof rawMsg !== 'object') continue;
      const m = rawMsg as Record<string, unknown>;
      const rawRole = String(m.role || 'user');
      const text = extractTextContent(m.content);

      if (rawRole === 'system' || rawRole === 'developer') {
        if (text) systemParts.push(text);
        continue;
      }

      const toolCalls: ToolCall[] = [];
      if (Array.isArray(m.tool_calls)) {
        for (const tc of m.tool_calls) {
          if (!tc || typeof tc !== 'object') continue;
          const t = tc as Record<string, unknown>;
          const fn = (t.function && typeof t.function === 'object'
            ? t.function
            : {}) as Record<string, unknown>;
          const args = typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {});
          toolCalls.push({
            id: String(t.id || `tc_${toolCalls.length}`),
            name: String(fn.name || t.name || 'unknown_tool'),
            arguments: args,
            parsedArguments: safeJsonParse(args),
          });
        }
      }

      messages.push({
        role: rawRole === 'assistant' ? 'assistant' : rawRole === 'tool' ? 'tool' : 'user',
        content: text,
        name: typeof m.name === 'string' ? m.name : undefined,
        toolCallId: typeof m.tool_call_id === 'string' ? m.tool_call_id : undefined,
        toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
      });
    }
  } else if (b.input !== undefined) {
    // OpenAI Responses API input
    if (typeof b.input === 'string') {
      messages.push({ role: 'user', content: b.input });
    } else if (Array.isArray(b.input)) {
      for (const item of b.input) {
        if (typeof item === 'string') {
          messages.push({ role: 'user', content: item });
        } else if (item && typeof item === 'object') {
          const it = item as Record<string, unknown>;
          if (it.type === 'function_call_output') {
            const outputContent =
              typeof it.output === 'string'
                ? it.output
                : extractTextContent(it.output ?? it.content ?? '');
            messages.push({
              role: 'tool',
              content: outputContent,
              toolCallId:
                typeof it.call_id === 'string'
                  ? it.call_id
                  : typeof it.id === 'string'
                    ? it.id
                    : undefined,
            });
            continue;
          }
          if (it.type === 'function_call') {
            const args =
              typeof it.arguments === 'string'
                ? it.arguments
                : JSON.stringify(it.arguments ?? {});
            const callId = String(it.call_id || it.id || `fc_${messages.length}`);
            messages.push({
              role: 'assistant',
              content: '',
              toolCalls: [
                {
                  id: callId,
                  name: String(it.name || 'function'),
                  arguments: args,
                  parsedArguments: safeJsonParse(args),
                },
              ],
            });
            continue;
          }
          const rawRole = typeof it.role === 'string' ? it.role.toLowerCase() : 'user';
          const content = extractTextContent(it.content ?? it.output ?? '');
          if (rawRole === 'system' || rawRole === 'developer') {
            if (content) systemParts.push(content);
          } else {
            const role: NormalizedMessage['role'] =
              rawRole === 'assistant' ? 'assistant' : rawRole === 'tool' ? 'tool' : 'user';
            messages.push({
              role,
              content,
              name: typeof it.name === 'string' ? it.name : undefined,
              toolCallId:
                typeof it.call_id === 'string'
                  ? it.call_id
                  : typeof it.tool_call_id === 'string'
                    ? it.tool_call_id
                    : undefined,
            });
          }
        }
      }
    }
  }

  const tools: ToolDefinition[] = [];
  if (Array.isArray(b.tools)) {
    for (const rawTool of b.tools) {
      if (!rawTool || typeof rawTool !== 'object') continue;
      const t = rawTool as Record<string, unknown>;
      if (t.function && typeof t.function === 'object') {
        const fn = t.function as Record<string, unknown>;
        tools.push({
          name: String(fn.name || 'tool'),
          description: typeof fn.description === 'string' ? fn.description : undefined,
          parameters: fn.parameters,
        });
      } else if (typeof t.name === 'string') {
        tools.push({
          name: t.name,
          description: typeof t.description === 'string' ? t.description : undefined,
          parameters: t.parameters,
        });
      }
    }
  }

  return {
    model,
    systemPrompt: systemParts.join('\n\n'),
    messages,
    tools,
    temperature,
    stream,
  };
}

export function parseOpenAIResponse(body: unknown): ParsedResponse {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;

  let errorMessage: string | null = null;
  if (b.error && typeof b.error === 'object') {
    errorMessage = extractErrorMessage(b.error);
  } else if (typeof b.error === 'string' && b.error) {
    errorMessage = b.error;
  } else if (b.status === 'failed') {
    errorMessage = 'Response failed';
  }

  const model = typeof b.model === 'string' ? b.model : undefined;
  let outputText = '';
  let outputThinking = '';
  let stopReason: string | undefined;
  const outputToolCalls: ToolCall[] = [];

  if (Array.isArray(b.choices) && b.choices.length > 0) {
    const choice = b.choices[0] as Record<string, unknown>;
    if (typeof choice.finish_reason === 'string') {
      stopReason = choice.finish_reason;
    }
    const message = (choice.message && typeof choice.message === 'object'
      ? choice.message
      : {}) as Record<string, unknown>;

    outputText = extractTextContent(message.content ?? choice.text ?? '');
    if (typeof message.reasoning_content === 'string') {
      outputThinking = message.reasoning_content;
    } else if (typeof message.reasoning === 'string') {
      outputThinking = message.reasoning;
    }

    if (Array.isArray(message.tool_calls)) {
      for (const tc of message.tool_calls) {
        if (!tc || typeof tc !== 'object') continue;
        const t = tc as Record<string, unknown>;
        const fn = (t.function && typeof t.function === 'object'
          ? t.function
          : {}) as Record<string, unknown>;
        const args = typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {});
        outputToolCalls.push({
          id: String(t.id || `call_${outputToolCalls.length}`),
          name: String(fn.name || 'unknown'),
          arguments: args,
          parsedArguments: safeJsonParse(args),
        });
      }
    }
  } else if (typeof b.output_text === 'string' || Array.isArray(b.output)) {
    // OpenAI Responses API shape
    const texts: string[] = [];
    const thinkingParts: string[] = [];
    if (Array.isArray(b.output)) {
      for (const item of b.output) {
        if (!item || typeof item !== 'object') continue;
        const it = item as Record<string, unknown>;
        if (it.type === 'function_call') {
          const args = typeof it.arguments === 'string' ? it.arguments : JSON.stringify(it.arguments ?? {});
          outputToolCalls.push({
            id: String(it.call_id || it.id || `fc_${outputToolCalls.length}`),
            name: String(it.name || 'function'),
            arguments: args,
            parsedArguments: safeJsonParse(args),
          });
        } else if (it.type === 'reasoning') {
          const reasoningText = extractReasoningText(it);
          if (reasoningText) thinkingParts.push(reasoningText);
        } else if (Array.isArray(it.content)) {
          texts.push(extractTextContent(it.content));
        } else if (typeof it.text === 'string') {
          texts.push(it.text);
        }
      }
    }
    outputText =
      typeof b.output_text === 'string' && b.output_text
        ? b.output_text
        : texts.filter(Boolean).join('\n');
    outputThinking = thinkingParts.filter(Boolean).join('\n');
  }

  const usage = (b.usage && typeof b.usage === 'object' ? b.usage : {}) as Record<string, unknown>;
  const inputTokens = Number(usage.prompt_tokens ?? usage.input_tokens ?? 0) || 0;
  const outputTokens = Number(usage.completion_tokens ?? usage.output_tokens ?? 0) || 0;
  const promptDetails = (usage.prompt_tokens_details ?? usage.input_tokens_details ?? {}) as Record<
    string,
    unknown
  >;
  const cachedTokens = Number(promptDetails.cached_tokens ?? 0) || 0;

  return {
    model,
    outputText,
    outputThinking,
    outputToolCalls,
    inputTokens,
    outputTokens,
    cachedTokens,
    ...(stopReason ? { stopReason } : {}),
    errorMessage,
  };
}

export function parseOpenAISSE(rawStream: string): ParsedResponse {
  let model: string | undefined;
  let outputText = '';
  let outputThinking = '';
  let stopReason: string | undefined;
  const toolAcc = new Map<number, { id: string; name: string; args: string }>();

  interface RespFuncCall {
    order: number;
    itemId: string;
    callId: string;
    name: string;
    args: string;
  }
  const respCalls: RespFuncCall[] = [];
  const respCallByItemId = new Map<string, RespFuncCall>();
  const respCallByOutputIndex = new Map<number, RespFuncCall>();
  let completedToolCalls: ToolCall[] = [];

  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens = 0;
  let errorMessage: string | null = null;

  const findOrCreateRespCall = (
    itemId: string | undefined,
    outputIndex: number | undefined,
  ): RespFuncCall => {
    if (itemId && respCallByItemId.has(itemId)) {
      return respCallByItemId.get(itemId)!;
    }
    if (outputIndex !== undefined && respCallByOutputIndex.has(outputIndex)) {
      return respCallByOutputIndex.get(outputIndex)!;
    }
    const entry: RespFuncCall = {
      order: outputIndex ?? respCalls.length,
      itemId: itemId ?? '',
      callId: itemId || `fc_${respCalls.length}`,
      name: '',
      args: '',
    };
    respCalls.push(entry);
    if (itemId) respCallByItemId.set(itemId, entry);
    if (outputIndex !== undefined) respCallByOutputIndex.set(outputIndex, entry);
    return entry;
  };

  const lines = rawStream.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) continue;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;

    let chunk: Record<string, unknown>;
    try {
      chunk = JSON.parse(payload) as Record<string, unknown>;
    } catch {
      continue;
    }

    if (typeof chunk.model === 'string') {
      model = chunk.model;
    }

    if (chunk.error && (typeof chunk.error === 'object' || typeof chunk.error === 'string')) {
      errorMessage = extractErrorMessage(chunk.error);
    }

    if (Array.isArray(chunk.choices) && chunk.choices.length > 0) {
      const choice = chunk.choices[0] as Record<string, unknown>;
      if (typeof choice.finish_reason === 'string') {
        stopReason = choice.finish_reason;
      }
      const delta = (choice.delta && typeof choice.delta === 'object'
        ? choice.delta
        : {}) as Record<string, unknown>;

      if (typeof delta.content === 'string') {
        outputText += delta.content;
      } else if (Array.isArray(delta.content)) {
        for (const part of delta.content) {
          if (typeof part === 'string') {
            outputText += part;
          } else if (part && typeof part === 'object') {
            const p = part as Record<string, unknown>;
            if (typeof p.text === 'string') outputText += p.text;
            else if (typeof p.output_text === 'string') outputText += p.output_text;
          }
        }
      }
      if (typeof delta.reasoning_content === 'string') {
        outputThinking += delta.reasoning_content;
      } else if (typeof delta.reasoning === 'string') {
        outputThinking += delta.reasoning;
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          if (!tc || typeof tc !== 'object') continue;
          const t = tc as Record<string, unknown>;
          const idx = typeof t.index === 'number' ? t.index : 0;
          const existing = toolAcc.get(idx) ?? {
            id: typeof t.id === 'string' ? t.id : `call_${idx}`,
            name: '',
            args: '',
          };
          if (typeof t.id === 'string' && t.id) existing.id = t.id;
          const fn = (t.function && typeof t.function === 'object'
            ? t.function
            : {}) as Record<string, unknown>;
          if (typeof fn.name === 'string' && fn.name) existing.name += fn.name;
          if (typeof fn.arguments === 'string') existing.args += fn.arguments;
          toolAcc.set(idx, existing);
        }
      }
    }

    // Responses API streaming events
    const evType = typeof chunk.type === 'string' ? chunk.type : '';
    if (
      (evType === 'response.created' || evType === 'response.in_progress') &&
      chunk.response &&
      typeof chunk.response === 'object'
    ) {
      const respObj = chunk.response as Record<string, unknown>;
      if (typeof respObj.model === 'string') model = respObj.model;
    } else if (evType === 'response.output_text.delta' && typeof chunk.delta === 'string') {
      outputText += chunk.delta;
    } else if (evType === 'response.output_text.done' && typeof chunk.text === 'string') {
      if (!outputText) outputText = chunk.text;
    } else if (
      (evType === 'response.reasoning_summary_text.delta' || evType === 'response.reasoning_text.delta') &&
      typeof chunk.delta === 'string'
    ) {
      outputThinking += chunk.delta;
    } else if (
      (evType === 'response.reasoning_summary_text.done' || evType === 'response.reasoning_text.done') &&
      typeof chunk.text === 'string'
    ) {
      if (!outputThinking) outputThinking = chunk.text;
    } else if (
      (evType === 'response.output_item.added' || evType === 'response.output_item.done') &&
      chunk.item &&
      typeof chunk.item === 'object'
    ) {
      const item = chunk.item as Record<string, unknown>;
      const outIdx = typeof chunk.output_index === 'number' ? chunk.output_index : undefined;
      if (item.type === 'function_call') {
        const itemId = typeof item.id === 'string' && item.id ? item.id : undefined;
        const entry = findOrCreateRespCall(itemId, outIdx);
        if (typeof item.call_id === 'string' && item.call_id) {
          entry.callId = item.call_id;
        } else if (itemId && !entry.callId) {
          entry.callId = itemId;
        }
        if (typeof item.name === 'string' && item.name) {
          entry.name = item.name;
        }
        if (typeof item.arguments === 'string' && item.arguments) {
          if (evType === 'response.output_item.done' || !entry.args) {
            entry.args = item.arguments;
          }
        }
      } else if (evType === 'response.output_item.done' && item.type === 'reasoning' && !outputThinking) {
        const reasoningText = extractReasoningText(item);
        if (reasoningText) outputThinking = reasoningText;
      }
    } else if (evType === 'response.function_call_arguments.delta') {
      const itemId = typeof chunk.item_id === 'string' && chunk.item_id ? chunk.item_id : undefined;
      const outIdx = typeof chunk.output_index === 'number' ? chunk.output_index : undefined;
      const entry =
        (itemId && respCallByItemId.get(itemId)) ||
        (outIdx !== undefined && respCallByOutputIndex.get(outIdx)) ||
        (itemId || outIdx !== undefined
          ? findOrCreateRespCall(itemId, outIdx)
          : respCalls[respCalls.length - 1] ?? findOrCreateRespCall(undefined, undefined));
      if (typeof chunk.delta === 'string') {
        entry.args += chunk.delta;
      }
    } else if (evType === 'response.function_call_arguments.done') {
      const itemId = typeof chunk.item_id === 'string' && chunk.item_id ? chunk.item_id : undefined;
      const outIdx = typeof chunk.output_index === 'number' ? chunk.output_index : undefined;
      const entry =
        (itemId && respCallByItemId.get(itemId)) ||
        (outIdx !== undefined && respCallByOutputIndex.get(outIdx)) ||
        (itemId || outIdx !== undefined
          ? findOrCreateRespCall(itemId, outIdx)
          : respCalls[respCalls.length - 1] ?? findOrCreateRespCall(undefined, undefined));
      if (typeof chunk.name === 'string' && chunk.name && !entry.name) {
        entry.name = chunk.name;
      }
      if (typeof chunk.arguments === 'string' && chunk.arguments.length > 0) {
        entry.args = chunk.arguments;
      }
    } else if (evType === 'response.failed') {
      if (chunk.response && typeof chunk.response === 'object') {
        const resp = parseOpenAIResponse(chunk.response);
        if (resp.model) model = resp.model;
        if (resp.inputTokens) inputTokens = resp.inputTokens;
        if (resp.outputTokens) outputTokens = resp.outputTokens;
        if (resp.cachedTokens) cachedTokens = resp.cachedTokens;
        if (resp.errorMessage) errorMessage = resp.errorMessage;
      }
      if (!errorMessage) {
        errorMessage = chunk.error ? extractErrorMessage(chunk.error) : 'Response failed';
      }
    } else if (evType === 'response.error' || evType === 'error') {
      if (chunk.error) {
        errorMessage = extractErrorMessage(chunk.error);
      } else if (typeof chunk.message === 'string' && chunk.message) {
        errorMessage = chunk.message;
      } else {
        errorMessage = JSON.stringify(chunk);
      }
    } else if (
      (evType === 'response.completed' || evType === 'response.incomplete') &&
      chunk.response &&
      typeof chunk.response === 'object'
    ) {
      const resp = parseOpenAIResponse(chunk.response);
      if (resp.model) model = resp.model;
      if (!outputText && resp.outputText) outputText = resp.outputText;
      if (!outputThinking && resp.outputThinking) outputThinking = resp.outputThinking;
      if (resp.inputTokens) inputTokens = resp.inputTokens;
      if (resp.outputTokens) outputTokens = resp.outputTokens;
      if (resp.cachedTokens) cachedTokens = resp.cachedTokens;
      if (resp.errorMessage && !errorMessage) errorMessage = resp.errorMessage;
      if (resp.outputToolCalls.length > 0) {
        completedToolCalls = resp.outputToolCalls;
      }
    }

    if (chunk.usage && typeof chunk.usage === 'object') {
      const usage = chunk.usage as Record<string, unknown>;
      inputTokens = Number(usage.prompt_tokens ?? usage.input_tokens ?? inputTokens) || inputTokens;
      outputTokens =
        Number(usage.completion_tokens ?? usage.output_tokens ?? outputTokens) || outputTokens;
      const details = (usage.prompt_tokens_details ?? usage.input_tokens_details ?? {}) as Record<
        string,
        unknown
      >;
      cachedTokens = Number(details.cached_tokens ?? cachedTokens) || cachedTokens;
    }
  }

  let outputToolCalls: ToolCall[];
  if (toolAcc.size > 0) {
    outputToolCalls = Array.from(toolAcc.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([, v]) => ({
        id: v.id,
        name: v.name || 'unknown',
        arguments: v.args || '{}',
        parsedArguments: safeJsonParse(v.args || '{}'),
      }));
  } else if (respCalls.length > 0) {
    outputToolCalls = [...respCalls]
      .sort((a, b) => a.order - b.order)
      .map((c, idx) => ({
        id: c.callId || c.itemId || `fc_${idx}`,
        name: c.name || 'unknown',
        arguments: c.args || '{}',
        parsedArguments: safeJsonParse(c.args || '{}'),
      }));
  } else {
    outputToolCalls = completedToolCalls;
  }

  return {
    model,
    outputText,
    outputThinking,
    outputToolCalls,
    inputTokens,
    outputTokens,
    cachedTokens,
    ...(stopReason ? { stopReason } : {}),
    errorMessage,
  };
}
