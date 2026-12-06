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
          if (p.type === 'image_url' || p.type === 'input_image') return '[image]';
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return content ? JSON.stringify(content) : '';
}

export function parseOpenAIRequest(body: unknown): ParsedRequest {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const model = typeof b.model === 'string' ? b.model : 'unknown';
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
          const role = it.role === 'assistant' ? 'assistant' : it.role === 'system' ? 'system' : 'user';
          const content = extractTextContent(it.content ?? it.output ?? '');
          if (role === 'system') {
            if (content) systemParts.push(content);
          } else {
            messages.push({ role, content });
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

  if (b.error && typeof b.error === 'object') {
    const err = b.error as Record<string, unknown>;
    return {
      model: typeof b.model === 'string' ? b.model : undefined,
      outputText: '',
      outputThinking: '',
      outputToolCalls: [],
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      errorMessage: typeof err.message === 'string' ? err.message : JSON.stringify(b.error),
    };
  }

  const model = typeof b.model === 'string' ? b.model : undefined;
  let outputText = '';
  let outputThinking = '';
  const outputToolCalls: ToolCall[] = [];

  if (Array.isArray(b.choices) && b.choices.length > 0) {
    const choice = b.choices[0] as Record<string, unknown>;
    const message = (choice.message && typeof choice.message === 'object'
      ? choice.message
      : {}) as Record<string, unknown>;

    outputText = extractTextContent(message.content ?? choice.text ?? '');
    if (typeof message.reasoning_content === 'string') {
      outputThinking = message.reasoning_content;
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
    if (typeof b.output_text === 'string') {
      outputText = b.output_text;
    } else if (Array.isArray(b.output)) {
      const texts: string[] = [];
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
        } else if (Array.isArray(it.content)) {
          texts.push(extractTextContent(it.content));
        }
      }
      outputText = texts.join('\n');
    }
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
    errorMessage: null,
  };
}

export function parseOpenAISSE(rawStream: string): ParsedResponse {
  let model: string | undefined;
  let outputText = '';
  let outputThinking = '';
  const toolAcc = new Map<number, { id: string; name: string; args: string }>();
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens = 0;
  let errorMessage: string | null = null;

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

    if (chunk.error && typeof chunk.error === 'object') {
      const err = chunk.error as Record<string, unknown>;
      errorMessage = typeof err.message === 'string' ? err.message : JSON.stringify(chunk.error);
    }

    if (Array.isArray(chunk.choices) && chunk.choices.length > 0) {
      const choice = chunk.choices[0] as Record<string, unknown>;
      const delta = (choice.delta && typeof choice.delta === 'object'
        ? choice.delta
        : {}) as Record<string, unknown>;

      if (typeof delta.content === 'string') {
        outputText += delta.content;
      }
      if (typeof delta.reasoning_content === 'string') {
        outputThinking += delta.reasoning_content;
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

    // Responses API streaming deltas
    if (chunk.type === 'response.output_text.delta' && typeof chunk.delta === 'string') {
      outputText += chunk.delta;
    }
    if (chunk.type === 'response.completed' && chunk.response && typeof chunk.response === 'object') {
      const resp = parseOpenAIResponse(chunk.response);
      if (!outputText && resp.outputText) outputText = resp.outputText;
      if (resp.inputTokens) inputTokens = resp.inputTokens;
      if (resp.outputTokens) outputTokens = resp.outputTokens;
      if (resp.cachedTokens) cachedTokens = resp.cachedTokens;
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

  const outputToolCalls: ToolCall[] = Array.from(toolAcc.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, v]) => ({
      id: v.id,
      name: v.name || 'unknown',
      arguments: v.args || '{}',
      parsedArguments: safeJsonParse(v.args || '{}'),
    }));

  return {
    model,
    outputText,
    outputThinking,
    outputToolCalls,
    inputTokens,
    outputTokens,
    cachedTokens,
    errorMessage,
  };
}
