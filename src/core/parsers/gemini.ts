import type { NormalizedMessage, ToolCall, ToolDefinition } from '../types.js';
import type { ParsedRequest, ParsedResponse } from './openai.js';

function extractGeminiModelFromPath(endpoint: string): string {
  const match = endpoint.match(/\/models\/([^/:?]+)/i);
  return match?.[1] ?? 'gemini-2.5-flash';
}

export function parseGeminiRequest(body: unknown, endpoint = ''): ParsedRequest {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const model =
    typeof b.model === 'string' ? b.model : extractGeminiModelFromPath(endpoint);
  const genCfg = (b.generationConfig && typeof b.generationConfig === 'object'
    ? b.generationConfig
    : {}) as Record<string, unknown>;
  const temperature = typeof genCfg.temperature === 'number' ? genCfg.temperature : null;
  const stream = endpoint.includes('streamGenerateContent');

  let systemPrompt = '';
  const sysInstr = b.systemInstruction ?? b.system_instruction;
  if (sysInstr && typeof sysInstr === 'object') {
    const parts = (sysInstr as Record<string, unknown>).parts;
    if (Array.isArray(parts)) {
      systemPrompt = parts
        .map((p) =>
          p && typeof p === 'object' && typeof (p as Record<string, unknown>).text === 'string'
            ? String((p as Record<string, unknown>).text)
            : '',
        )
        .filter(Boolean)
        .join('\n');
    }
  }

  const messages: NormalizedMessage[] = [];
  if (Array.isArray(b.contents)) {
    for (const item of b.contents) {
      if (!item || typeof item !== 'object') continue;
      const c = item as Record<string, unknown>;
      const role = c.role === 'model' ? 'assistant' : 'user';
      const parts = Array.isArray(c.parts) ? c.parts : [];
      const texts: string[] = [];
      const toolCalls: ToolCall[] = [];
      const toolResponses: Array<{ name: string; content: string }> = [];

      for (const part of parts) {
        if (!part || typeof part !== 'object') continue;
        const p = part as Record<string, unknown>;
        if (typeof p.text === 'string') {
          texts.push(p.text);
        } else if (p.functionCall && typeof p.functionCall === 'object') {
          const fc = p.functionCall as Record<string, unknown>;
          toolCalls.push({
            id: `gem_fc_${toolCalls.length}`,
            name: String(fc.name || 'function'),
            arguments: JSON.stringify(fc.args ?? {}),
            parsedArguments: fc.args,
          });
        } else if (p.functionResponse && typeof p.functionResponse === 'object') {
          const fr = p.functionResponse as Record<string, unknown>;
          toolResponses.push({
            name: String(fr.name || 'function'),
            content: JSON.stringify(fr.response ?? {}),
          });
        }
      }

      if (toolResponses.length > 0) {
        for (const tr of toolResponses) {
          messages.push({
            role: 'tool',
            name: tr.name,
            content: tr.content,
          });
        }
      }

      if (texts.length > 0 || toolCalls.length > 0) {
        messages.push({
          role,
          content: texts.join('\n'),
          toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
        });
      }
    }
  }

  const tools: ToolDefinition[] = [];
  if (Array.isArray(b.tools)) {
    for (const toolEntry of b.tools) {
      if (!toolEntry || typeof toolEntry !== 'object') continue;
      const decls = (toolEntry as Record<string, unknown>).functionDeclarations;
      if (Array.isArray(decls)) {
        for (const decl of decls) {
          if (!decl || typeof decl !== 'object') continue;
          const d = decl as Record<string, unknown>;
          tools.push({
            name: String(d.name || 'function'),
            description: typeof d.description === 'string' ? d.description : undefined,
            parameters: d.parameters,
          });
        }
      }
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

export function parseGeminiResponse(body: unknown): ParsedResponse {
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

  const texts: string[] = [];
  const thoughts: string[] = [];
  const outputToolCalls: ToolCall[] = [];

  if (Array.isArray(b.candidates) && b.candidates.length > 0) {
    const candidate = b.candidates[0] as Record<string, unknown>;
    const content = (candidate.content && typeof candidate.content === 'object'
      ? candidate.content
      : {}) as Record<string, unknown>;
    const parts = Array.isArray(content.parts) ? content.parts : [];
    for (const part of parts) {
      if (!part || typeof part !== 'object') continue;
      const p = part as Record<string, unknown>;
      if (p.thought === true && typeof p.text === 'string') {
        thoughts.push(p.text);
      } else if (typeof p.text === 'string') {
        texts.push(p.text);
      } else if (p.functionCall && typeof p.functionCall === 'object') {
        const fc = p.functionCall as Record<string, unknown>;
        outputToolCalls.push({
          id: `gem_fc_${outputToolCalls.length}`,
          name: String(fc.name || 'function'),
          arguments: JSON.stringify(fc.args ?? {}),
          parsedArguments: fc.args,
        });
      }
    }
  }

  const usage = (b.usageMetadata && typeof b.usageMetadata === 'object'
    ? b.usageMetadata
    : {}) as Record<string, unknown>;

  return {
    model: typeof b.modelVersion === 'string' ? b.modelVersion : undefined,
    outputText: texts.join('\n'),
    outputThinking: thoughts.join('\n'),
    outputToolCalls,
    inputTokens: Number(usage.promptTokenCount ?? 0) || 0,
    outputTokens: Number(usage.candidatesTokenCount ?? 0) || 0,
    cachedTokens: Number(usage.cachedContentTokenCount ?? 0) || 0,
    errorMessage: null,
  };
}

export function parseGeminiSSE(rawStream: string): ParsedResponse {
  let model: string | undefined;
  let outputText = '';
  let outputThinking = '';
  const outputToolCalls: ToolCall[] = [];
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens = 0;
  let errorMessage: string | null = null;

  const lines = rawStream.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) continue;
    const payload = trimmed.slice(5).trim();
    if (!payload) continue;

    let chunk: unknown;
    try {
      chunk = JSON.parse(payload);
    } catch {
      continue;
    }

    const parsed = parseGeminiResponse(chunk);
    if (parsed.model) model = parsed.model;
    if (parsed.outputText) outputText += parsed.outputText;
    if (parsed.outputThinking) outputThinking += parsed.outputThinking;
    if (parsed.outputToolCalls.length > 0) outputToolCalls.push(...parsed.outputToolCalls);
    if (parsed.inputTokens) inputTokens = parsed.inputTokens;
    if (parsed.outputTokens) outputTokens = parsed.outputTokens;
    if (parsed.cachedTokens) cachedTokens = parsed.cachedTokens;
    if (parsed.errorMessage) errorMessage = parsed.errorMessage;
  }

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
