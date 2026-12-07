import type { Provider } from '../types.js';
import {
  parseAnthropicRequest,
  parseAnthropicResponse,
  parseAnthropicSSE,
} from './anthropic.js';
import {
  parseBedrockRequest,
  parseBedrockResponse,
  parseBedrockSSE,
} from './bedrock.js';
import {
  parseGeminiRequest,
  parseGeminiResponse,
  parseGeminiSSE,
} from './gemini.js';
import {
  isMcpJsonRpcPayload,
  parseMcpRequest,
  parseMcpResponse,
  parseMcpSSE,
} from './mcp.js';
import {
  parseOpenAIRequest,
  parseOpenAIResponse,
  parseOpenAISSE,
  type ParsedRequest,
  type ParsedResponse,
} from './openai.js';

export type { ParsedRequest, ParsedResponse };
export { parseBedrockRequest, parseBedrockResponse, parseBedrockSSE };

function hasHeader(headers: Record<string, string>, name: string): boolean {
  if (headers[name]) return true;
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target && Boolean(v)) return true;
  }
  return false;
}

function hasSseDataLines(raw: string): boolean {
  return /(?:^|\r?\n)\s*data:/m.test(raw);
}

function emptyParsedResponse(): ParsedResponse {
  return {
    outputText: '',
    outputThinking: '',
    outputToolCalls: [],
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    errorMessage: null,
  };
}

export function detectProvider(
  endpoint: string,
  headers: Record<string, string>,
  model?: string,
  explicitUpstream?: string,
  body?: unknown,
): Provider {
  const lowerPath = endpoint.toLowerCase();
  const upstreamLower = (explicitUpstream || '').toLowerCase();

  if (lowerPath.startsWith('/mcp') || isMcpJsonRpcPayload(body)) {
    return 'mcp';
  }
  if (
    /\/model\/[^/?#]+\/converse(?:-stream)?(?:[/?#]|$)/i.test(lowerPath) ||
    upstreamLower.includes('bedrock-runtime') ||
    lowerPath.includes('bedrock-runtime')
  ) {
    return 'bedrock';
  }
  if (
    lowerPath.includes('/openai/deployments/') ||
    upstreamLower.includes('openai.azure.com') ||
    lowerPath.includes('openai.azure.com') ||
    (hasHeader(headers, 'api-key') &&
      (lowerPath.includes('api-version=') || hasHeader(headers, 'api-version')))
  ) {
    return 'azure';
  }
  if (
    lowerPath.startsWith('/v1/messages') ||
    hasHeader(headers, 'anthropic-version') ||
    upstreamLower.includes('anthropic')
  ) {
    return 'anthropic';
  }
  if (
    lowerPath.startsWith('/v1beta') ||
    hasHeader(headers, 'x-goog-api-key') ||
    upstreamLower.includes('generativelanguage.googleapis') ||
    upstreamLower.includes('gemini')
  ) {
    return 'gemini';
  }
  if (
    lowerPath.startsWith('/api/chat') ||
    lowerPath.startsWith('/api/generate') ||
    upstreamLower.includes('11434') ||
    upstreamLower.includes('ollama')
  ) {
    return 'ollama';
  }
  if (
    lowerPath.startsWith('/v1/chat/completions') ||
    lowerPath.startsWith('/v1/responses') ||
    lowerPath.startsWith('/v1/embeddings') ||
    upstreamLower.includes('openai')
  ) {
    return 'openai';
  }
  if (model && /^(llama|qwen|mistral|codellama|phi|gemma)/i.test(model)) {
    return 'ollama';
  }
  return 'custom';
}

export function parseProviderRequest(
  provider: Provider,
  body: unknown,
  endpoint = '',
): ParsedRequest {
  if (provider === 'mcp') {
    return parseMcpRequest(body);
  }
  if (provider === 'bedrock') {
    return parseBedrockRequest(body, endpoint);
  }
  if (provider === 'anthropic') {
    return parseAnthropicRequest(body);
  }
  if (provider === 'gemini') {
    return parseGeminiRequest(body, endpoint);
  }
  return parseOpenAIRequest(body, endpoint);
}

export function parseProviderResponse(
  provider: Provider,
  bodyOrStream: unknown,
  isStream = false,
): ParsedResponse {
  if (provider === 'mcp') {
    if (typeof bodyOrStream === 'string') {
      try {
        const parsedJson: unknown = JSON.parse(bodyOrStream);
        if (parsedJson && typeof parsedJson === 'object') {
          return parseMcpResponse(parsedJson);
        }
      } catch {
        // Not plain JSON — try MCP Streamable HTTP SSE before falling back
      }
      const sseParsed = parseMcpSSE(bodyOrStream);
      if (sseParsed) {
        return sseParsed;
      }
      return parseMcpResponse({ result: { content: [{ type: 'text', text: bodyOrStream }] } });
    }
    return parseMcpResponse(bodyOrStream);
  }

  if (isStream) {
    const raw = typeof bodyOrStream === 'string' ? bodyOrStream : JSON.stringify(bodyOrStream);
    if (provider === 'anthropic') return parseAnthropicSSE(raw);
    if (provider === 'gemini') return parseGeminiSSE(raw);
    if (provider === 'bedrock') return parseBedrockSSE(raw);
    return parseOpenAISSE(raw);
  }

  if (typeof bodyOrStream === 'string') {
    if (hasSseDataLines(bodyOrStream)) {
      if (provider === 'anthropic') return parseAnthropicSSE(bodyOrStream);
      if (provider === 'gemini') return parseGeminiSSE(bodyOrStream);
      if (provider === 'bedrock') return parseBedrockSSE(bodyOrStream);
      return parseOpenAISSE(bodyOrStream);
    }
    try {
      const parsedJson: unknown = JSON.parse(bodyOrStream);
      if (!parsedJson || typeof parsedJson !== 'object') {
        return emptyParsedResponse();
      }
      if (provider === 'anthropic') return parseAnthropicResponse(parsedJson);
      if (provider === 'gemini') return parseGeminiResponse(parsedJson);
      if (provider === 'bedrock') return parseBedrockResponse(parsedJson);
      return parseOpenAIResponse(parsedJson);
    } catch {
      if (provider === 'bedrock') return parseBedrockSSE(bodyOrStream);
      return emptyParsedResponse();
    }
  }

  if (provider === 'anthropic') return parseAnthropicResponse(bodyOrStream);
  if (provider === 'gemini') return parseGeminiResponse(bodyOrStream);
  if (provider === 'bedrock') return parseBedrockResponse(bodyOrStream);
  return parseOpenAIResponse(bodyOrStream);
}
