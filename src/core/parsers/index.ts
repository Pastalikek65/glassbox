import type { Provider } from '../types.js';
import {
  parseAnthropicRequest,
  parseAnthropicResponse,
  parseAnthropicSSE,
} from './anthropic.js';
import {
  parseGeminiRequest,
  parseGeminiResponse,
  parseGeminiSSE,
} from './gemini.js';
import { isMcpJsonRpcPayload, parseMcpRequest, parseMcpResponse } from './mcp.js';
import {
  parseOpenAIRequest,
  parseOpenAIResponse,
  parseOpenAISSE,
  type ParsedRequest,
  type ParsedResponse,
} from './openai.js';

export type { ParsedRequest, ParsedResponse };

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
  if (lowerPath.startsWith('/v1/messages') || headers['anthropic-version'] || upstreamLower.includes('anthropic')) {
    return 'anthropic';
  }
  if (lowerPath.startsWith('/v1beta') || headers['x-goog-api-key'] || upstreamLower.includes('generativelanguage.googleapis')) {
    return 'gemini';
  }
  if (upstreamLower.includes('11434') || upstreamLower.includes('ollama')) {
    return 'ollama';
  }
  if (model && /^(llama|qwen|mistral|codellama|phi|gemma)/i.test(model)) {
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
  if (provider === 'anthropic') {
    return parseAnthropicRequest(body);
  }
  if (provider === 'gemini') {
    return parseGeminiRequest(body, endpoint);
  }
  return parseOpenAIRequest(body);
}

export function parseProviderResponse(
  provider: Provider,
  bodyOrStream: unknown,
  isStream = false,
): ParsedResponse {
  if (provider === 'mcp') {
    if (typeof bodyOrStream === 'string') {
      try {
        return parseMcpResponse(JSON.parse(bodyOrStream));
      } catch {
        return parseMcpResponse({ result: { content: [{ type: 'text', text: bodyOrStream }] } });
      }
    }
    return parseMcpResponse(bodyOrStream);
  }

  if (isStream || typeof bodyOrStream === 'string') {
    const raw = typeof bodyOrStream === 'string' ? bodyOrStream : JSON.stringify(bodyOrStream);
    if (provider === 'anthropic') return parseAnthropicSSE(raw);
    if (provider === 'gemini') return parseGeminiSSE(raw);
    return parseOpenAISSE(raw);
  }

  if (provider === 'anthropic') return parseAnthropicResponse(bodyOrStream);
  if (provider === 'gemini') return parseGeminiResponse(bodyOrStream);
  return parseOpenAIResponse(bodyOrStream);
}
