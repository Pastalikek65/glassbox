import type { NormalizedMessage, ToolCall, ToolDefinition } from '../types.js';
import type { ParsedRequest, ParsedResponse } from './openai.js';

function isSingleMcpRequest(body: unknown): boolean {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const b = body as Record<string, unknown>;
  return b.jsonrpc === '2.0' && typeof b.method === 'string';
}

export function isMcpJsonRpcPayload(body: unknown): boolean {
  if (Array.isArray(body)) {
    return (
      body.length > 0 &&
      body.every(
        (item) =>
          Boolean(item) &&
          typeof item === 'object' &&
          !Array.isArray(item) &&
          (item as Record<string, unknown>).jsonrpc === '2.0',
      ) &&
      body.some((item) => isSingleMcpRequest(item))
    );
  }
  return isSingleMcpRequest(body);
}

function parseSingleMcpRequest(body: unknown, index = 0): {
  method: string;
  messages: NormalizedMessage[];
  tools: ToolDefinition[];
} {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const method = typeof b.method === 'string' ? b.method : 'unknown';
  const params = (b.params && typeof b.params === 'object' ? b.params : {}) as Record<
    string,
    unknown
  >;

  const messages: NormalizedMessage[] = [];
  const tools: ToolDefinition[] = [];

  if (method === 'tools/call') {
    const toolName = typeof params.name === 'string' ? params.name : 'mcp_tool';
    const argsStr = JSON.stringify(params.arguments ?? {}, null, 2);
    messages.push({
      role: 'user',
      content: `MCP tools/call -> ${toolName}`,
      toolCalls: [
        {
          id: String(b.id ?? `mcp_${index + 1}`),
          name: toolName,
          arguments: argsStr,
          parsedArguments: params.arguments,
        },
      ],
    });
  } else if (method === 'resources/read') {
    messages.push({
      role: 'user',
      content: `MCP resources/read -> ${String(params.uri ?? '')}`,
    });
  } else if (method === 'prompts/get') {
    messages.push({
      role: 'user',
      content: `MCP prompts/get -> ${String(params.name ?? '')}`,
    });
  } else {
    messages.push({
      role: 'user',
      content: `MCP ${method}${Object.keys(params).length ? `: ${JSON.stringify(params)}` : ''}`,
    });
  }

  return { method, messages, tools };
}

export function parseMcpRequest(body: unknown): ParsedRequest {
  if (Array.isArray(body) && body.length > 0) {
    const items = body.filter((item) => item && typeof item === 'object');
    if (items.length === 1) {
      const single = parseSingleMcpRequest(items[0], 0);
      return {
        model: `mcp:${single.method}`,
        systemPrompt: `JSON-RPC 2.0 MCP Method: ${single.method}`,
        messages: single.messages,
        tools: single.tools,
        temperature: null,
        stream: false,
      };
    }
    if (items.length > 1) {
      const methods: string[] = [];
      const messages: NormalizedMessage[] = [];
      const tools: ToolDefinition[] = [];
      for (let i = 0; i < items.length; i++) {
        const parsed = parseSingleMcpRequest(items[i], i);
        methods.push(parsed.method);
        messages.push(...parsed.messages);
        tools.push(...parsed.tools);
      }
      return {
        model: `mcp:batch(${methods.join(',')})`,
        systemPrompt: `JSON-RPC 2.0 MCP Batch (${items.length}): ${methods.join(', ')}`,
        messages,
        tools,
        temperature: null,
        stream: false,
      };
    }
  }

  const single = parseSingleMcpRequest(body, 0);
  return {
    model: `mcp:${single.method}`,
    systemPrompt: `JSON-RPC 2.0 MCP Method: ${single.method}`,
    messages: single.messages,
    tools: single.tools,
    temperature: null,
    stream: false,
  };
}

function parseSingleMcpResponse(body: unknown): ParsedResponse {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;

  if (b.error && typeof b.error === 'object') {
    const err = b.error as Record<string, unknown>;
    return {
      outputText: '',
      outputThinking: '',
      outputToolCalls: [],
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      errorMessage: typeof err.message === 'string' ? err.message : JSON.stringify(err),
    };
  }

  const result = (b.result && typeof b.result === 'object' ? b.result : {}) as Record<
    string,
    unknown
  >;

  let outputText = '';
  const outputToolCalls: ToolCall[] = [];

  if (Array.isArray(result.content)) {
    outputText = result.content
      .map((part) => {
        if (part && typeof part === 'object' && typeof (part as Record<string, unknown>).text === 'string') {
          return String((part as Record<string, unknown>).text);
        }
        return JSON.stringify(part);
      })
      .join('\n');
  } else if (Array.isArray(result.tools)) {
    const names = result.tools
      .map((t) =>
        t && typeof t === 'object' && typeof (t as Record<string, unknown>).name === 'string'
          ? String((t as Record<string, unknown>).name)
          : '',
      )
      .filter(Boolean);
    outputText = `Discovered ${names.length} MCP tool(s): ${names.join(', ')}`;
  } else if (Array.isArray(result.contents)) {
    outputText = JSON.stringify(result.contents, null, 2);
  } else if (b.result !== undefined) {
    outputText = JSON.stringify(b.result, null, 2);
  }

  if (result.isError === true) {
    return {
      outputText,
      outputThinking: '',
      outputToolCalls,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      errorMessage: outputText || 'MCP tool returned isError: true',
    };
  }

  return {
    outputText,
    outputThinking: '',
    outputToolCalls,
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    errorMessage: null,
  };
}

export function parseMcpResponse(body: unknown): ParsedResponse {
  if (Array.isArray(body)) {
    const texts: string[] = [];
    const errors: string[] = [];
    const outputToolCalls: ToolCall[] = [];

    for (const item of body) {
      const parsed = parseSingleMcpResponse(item);
      if (parsed.outputText) texts.push(parsed.outputText);
      if (parsed.outputToolCalls.length > 0) outputToolCalls.push(...parsed.outputToolCalls);
      if (parsed.errorMessage) errors.push(parsed.errorMessage);
    }

    return {
      outputText: texts.join('\n'),
      outputThinking: '',
      outputToolCalls,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      errorMessage: errors.length > 0 ? errors.join('; ') : null,
    };
  }

  return parseSingleMcpResponse(body);
}

function isJsonRpcResponseObject(val: unknown): boolean {
  if (Array.isArray(val)) {
    return val.some((item) => isJsonRpcResponseObject(item));
  }
  if (!val || typeof val !== 'object') return false;
  const obj = val as Record<string, unknown>;
  return obj.result !== undefined || obj.error !== undefined;
}

export function parseMcpSSE(rawStream: string): ParsedResponse | null {
  let sawDataLine = false;
  let dataLines: string[] = [];
  let lastJsonRpcResponse: unknown;
  let lastJsonPayload: unknown;

  const consumeJson = (parsed: unknown) => {
    if (parsed && typeof parsed === 'object') {
      lastJsonPayload = parsed;
      if (isJsonRpcResponseObject(parsed)) {
        lastJsonRpcResponse = parsed;
      }
    }
  };

  const flushFrame = () => {
    if (dataLines.length === 0) return;
    const joined = dataLines.join('\n').trim();
    const pending = dataLines;
    dataLines = [];
    if (!joined || joined === '[DONE]') return;
    try {
      consumeJson(JSON.parse(joined));
    } catch {
      if (pending.length > 1) {
        for (const singleLine of pending) {
          const t = singleLine.trim();
          if (!t || t === '[DONE]') continue;
          try {
            consumeJson(JSON.parse(t));
          } catch {
            // skip malformed line
          }
        }
      }
    }
  };

  const lines = rawStream.split(/\r?\n/);
  for (const line of lines) {
    if (line.trim() === '') {
      flushFrame();
      continue;
    }
    const leadingTrimmed = line.trimStart();
    if (leadingTrimmed.startsWith('data:')) {
      sawDataLine = true;
      let dataPart = leadingTrimmed.slice(5);
      if (dataPart.startsWith(' ')) dataPart = dataPart.slice(1);
      dataLines.push(dataPart);
    }
  }
  flushFrame();

  if (!sawDataLine) return null;
  if (lastJsonRpcResponse !== undefined) {
    return parseMcpResponse(lastJsonRpcResponse);
  }
  if (lastJsonPayload !== undefined) {
    return parseMcpResponse(lastJsonPayload);
  }
  return null;
}
