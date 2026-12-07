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
  const rawGenCfg = b.generationConfig ?? b.generation_config;
  const genCfg = (rawGenCfg && typeof rawGenCfg === 'object'
    ? rawGenCfg
    : {}) as Record<string, unknown>;
  const temperature = typeof genCfg.temperature === 'number' ? genCfg.temperature : null;
  const stream = endpoint.includes('streamGenerateContent');

  let systemPrompt = '';
  const sysInstr = b.systemInstruction ?? b.system_instruction;
  if (typeof sysInstr === 'string') {
    systemPrompt = sysInstr;
  } else if (sysInstr && typeof sysInstr === 'object') {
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

  let reqToolCounter = 0;
  const messages: NormalizedMessage[] = [];
  if (Array.isArray(b.contents)) {
    for (const item of b.contents) {
      if (!item || typeof item !== 'object') continue;
      const c = item as Record<string, unknown>;
      const role = c.role === 'model' ? 'assistant' : 'user';
      const parts = Array.isArray(c.parts) ? c.parts : [];
      const texts: string[] = [];
      const toolCalls: ToolCall[] = [];
      const toolResponses: Array<{ name: string; id?: string; content: string }> = [];

      for (const part of parts) {
        if (!part || typeof part !== 'object') continue;
        const p = part as Record<string, unknown>;
        const rawFc = p.functionCall ?? p.function_call;
        const rawFr = p.functionResponse ?? p.function_response;
        if (typeof p.text === 'string') {
          texts.push(p.text);
        } else if (rawFc && typeof rawFc === 'object') {
          const fc = rawFc as Record<string, unknown>;
          const callId =
            typeof fc.id === 'string' && fc.id ? fc.id : `gem_fc_${reqToolCounter++}`;
          toolCalls.push({
            id: callId,
            name: String(fc.name || 'function'),
            arguments: JSON.stringify(fc.args ?? {}),
            parsedArguments: fc.args,
          });
        } else if (rawFr && typeof rawFr === 'object') {
          const fr = rawFr as Record<string, unknown>;
          toolResponses.push({
            name: String(fr.name || 'function'),
            id: typeof fr.id === 'string' && fr.id ? fr.id : undefined,
            content: JSON.stringify(fr.response ?? {}),
          });
        }
      }

      if (toolResponses.length > 0) {
        for (const tr of toolResponses) {
          messages.push({
            role: 'tool',
            name: tr.name,
            toolCallId: tr.id,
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
      const te = toolEntry as Record<string, unknown>;
      const decls = te.functionDeclarations ?? te.function_declarations;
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

interface GeminiChunkResult {
  model?: string;
  outputText: string;
  outputThinking: string;
  outputToolCalls: ToolCall[];
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  hasUsage: boolean;
  hardError: string | null;
  safetyNote: string | null;
  stopReason?: string;
}

function parseSingleGeminiChunk(body: unknown, fcCounter: { n: number }): GeminiChunkResult {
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
      hasUsage: false,
      hardError: typeof err.message === 'string' ? err.message : JSON.stringify(err),
      safetyNote: null,
    };
  }

  const texts: string[] = [];
  const thoughts: string[] = [];
  const outputToolCalls: ToolCall[] = [];
  let finishReason: string | undefined;

  if (Array.isArray(b.candidates) && b.candidates.length > 0) {
    const candidate = b.candidates[0] as Record<string, unknown>;
    const rawFinish = candidate.finishReason ?? candidate.finish_reason;
    if (typeof rawFinish === 'string' && rawFinish) {
      finishReason = rawFinish;
    }
    const content = (candidate.content && typeof candidate.content === 'object'
      ? candidate.content
      : {}) as Record<string, unknown>;
    const parts = Array.isArray(content.parts) ? content.parts : [];
    for (const part of parts) {
      if (!part || typeof part !== 'object') continue;
      const p = part as Record<string, unknown>;
      const rawFc = p.functionCall ?? p.function_call;
      if (p.thought === true && typeof p.text === 'string') {
        thoughts.push(p.text);
      } else if (typeof p.text === 'string') {
        texts.push(p.text);
      } else if (rawFc && typeof rawFc === 'object') {
        const fc = rawFc as Record<string, unknown>;
        const callId =
          typeof fc.id === 'string' && fc.id ? fc.id : `gem_fc_${fcCounter.n++}`;
        outputToolCalls.push({
          id: callId,
          name: String(fc.name || 'function'),
          arguments: JSON.stringify(fc.args ?? {}),
          parsedArguments: fc.args,
        });
      }
    }
  }

  const rawPromptFeedback = b.promptFeedback ?? b.prompt_feedback;
  const promptFeedback = (rawPromptFeedback && typeof rawPromptFeedback === 'object'
    ? rawPromptFeedback
    : {}) as Record<string, unknown>;
  const rawBlockReason = promptFeedback.blockReason ?? promptFeedback.block_reason;
  const blockReason =
    typeof rawBlockReason === 'string' && rawBlockReason && rawBlockReason !== 'BLOCK_REASON_UNSPECIFIED'
      ? rawBlockReason
      : undefined;

  let safetyNote: string | null = null;
  if (blockReason) {
    safetyNote = `Gemini blocked response (blockReason: ${blockReason})`;
  } else if (finishReason === 'SAFETY') {
    safetyNote = 'Gemini response blocked by safety filter (finishReason: SAFETY)';
  }

  const rawUsage = b.usageMetadata ?? b.usage_metadata;
  const hasUsage = Boolean(rawUsage && typeof rawUsage === 'object');
  const usage = (hasUsage ? rawUsage : {}) as Record<string, unknown>;
  const inputTokens = Number(usage.promptTokenCount ?? usage.prompt_token_count ?? 0) || 0;
  const candidatesTokens = Number(usage.candidatesTokenCount ?? usage.candidates_token_count ?? 0) || 0;
  const thoughtsTokens = Number(usage.thoughtsTokenCount ?? usage.thoughts_token_count ?? 0) || 0;
  const outputTokens = candidatesTokens + thoughtsTokens;
  const cachedTokens = Number(usage.cachedContentTokenCount ?? usage.cached_content_token_count ?? 0) || 0;

  const rawModel = b.modelVersion ?? b.model_version;
  const model = typeof rawModel === 'string' ? rawModel : undefined;

  return {
    model,
    outputText: texts.join('\n'),
    outputThinking: thoughts.join('\n'),
    outputToolCalls,
    inputTokens,
    outputTokens,
    cachedTokens,
    hasUsage,
    hardError: null,
    safetyNote,
    stopReason: finishReason,
  };
}

function aggregateGeminiChunks(chunks: unknown[], fcCounter: { n: number }): ParsedResponse {
  let model: string | undefined;
  let outputText = '';
  let outputThinking = '';
  const outputToolCalls: ToolCall[] = [];
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens = 0;
  let hardError: string | null = null;
  let safetyNote: string | null = null;
  let stopReason: string | undefined;

  for (const chunk of chunks) {
    const parsed = parseSingleGeminiChunk(chunk, fcCounter);
    if (parsed.model) model = parsed.model;
    if (parsed.outputText) outputText += parsed.outputText;
    if (parsed.outputThinking) outputThinking += parsed.outputThinking;
    if (parsed.outputToolCalls.length > 0) outputToolCalls.push(...parsed.outputToolCalls);
    if (parsed.hasUsage) {
      if (parsed.inputTokens) inputTokens = parsed.inputTokens;
      if (parsed.outputTokens) outputTokens = parsed.outputTokens;
      if (parsed.cachedTokens) cachedTokens = parsed.cachedTokens;
    }
    if (parsed.hardError) hardError = parsed.hardError;
    if (parsed.safetyNote) safetyNote = parsed.safetyNote;
    if (parsed.stopReason) stopReason = parsed.stopReason;
  }

  const errorMessage =
    hardError ?? (!outputText && outputToolCalls.length === 0 ? safetyNote : null);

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

export function parseGeminiResponse(body: unknown): ParsedResponse {
  const fcCounter = { n: 0 };
  if (Array.isArray(body)) {
    return aggregateGeminiChunks(body, fcCounter);
  }
  const single = parseSingleGeminiChunk(body, fcCounter);
  const errorMessage =
    single.hardError ??
    (!single.outputText && single.outputToolCalls.length === 0 ? single.safetyNote : null);
  return {
    model: single.model,
    outputText: single.outputText,
    outputThinking: single.outputThinking,
    outputToolCalls: single.outputToolCalls,
    inputTokens: single.inputTokens,
    outputTokens: single.outputTokens,
    cachedTokens: single.cachedTokens,
    ...(single.stopReason ? { stopReason: single.stopReason } : {}),
    errorMessage,
  };
}

export function parseGeminiSSE(rawStream: string): ParsedResponse {
  const chunks: unknown[] = [];
  let sawDataLine = false;
  let dataLines: string[] = [];

  const flushFrame = () => {
    if (dataLines.length === 0) return;
    const joined = dataLines.join('\n').trim();
    const pending = dataLines;
    dataLines = [];
    if (!joined || joined === '[DONE]') return;
    try {
      const parsed: unknown = JSON.parse(joined);
      if (Array.isArray(parsed)) {
        chunks.push(...parsed);
      } else {
        chunks.push(parsed);
      }
    } catch {
      if (pending.length > 1) {
        for (const singleLine of pending) {
          const t = singleLine.trim();
          if (!t || t === '[DONE]') continue;
          try {
            const parsed: unknown = JSON.parse(t);
            if (Array.isArray(parsed)) chunks.push(...parsed);
            else chunks.push(parsed);
          } catch {
            // skip malformed frame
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

  if (!sawDataLine) {
    const trimmedRaw = rawStream.trim();
    if (trimmedRaw) {
      try {
        const parsed: unknown = JSON.parse(trimmedRaw);
        if (parsed && typeof parsed === 'object') {
          return parseGeminiResponse(parsed);
        }
      } catch {
        // Not valid JSON
      }
    }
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

  return aggregateGeminiChunks(chunks, { n: 0 });
}
