import type { NormalizedMessage, ToolCall, ToolDefinition } from '../types.js';
import type { ParsedRequest, ParsedResponse } from './openai.js';

export function isMcpJsonRpcPayload(body: unknown): boolean {
  if (!body || typeof body !== 'object') return false;
  const b = body as Record<string, unknown>;
  return b.jsonrpc === '2.0' && typeof b.method === 'string';
}

export function parseMcpRequest(body: unknown): ParsedRequest {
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
          id: String(b.id ?? 'mcp_1'),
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

  return {
    model: `mcp:${method}`,
    systemPrompt: `JSON-RPC 2.0 MCP Method: ${method}`,
    messages,
    tools,
    temperature: null,
    stream: false,
  };
}

export function parseMcpResponse(body: unknown): ParsedResponse {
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
