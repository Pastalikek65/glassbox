import { createHash } from 'node:crypto';
import type { NormalizedMessage, Provider, ToolDefinition } from './types.js';

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) {
        sorted[key] = canonicalize(v);
      }
    }
    return sorted;
  }
  return value;
}

function canonicalizeJsonString(raw: string): string {
  try {
    return JSON.stringify(canonicalize(JSON.parse(raw)));
  } catch {
    return raw.trim();
  }
}

export function computeCassetteKey(params: {
  provider: Provider;
  endpoint: string;
  model: string;
  systemPrompt: string;
  messages: NormalizedMessage[];
  tools: ToolDefinition[];
  temperature: number | null;
  stream: boolean;
  responseFormat?: unknown;
  toolChoice?: unknown;
  maxTokens?: number | null;
  reasoningEffort?: unknown;
  seed?: number | null;
  requestBody?: unknown;
}): string {
  // Normalize volatile provider-generated toolCallIds positionally so multi-turn
  // replays hit recorded cassettes even when tool call IDs differ across runs.
  const toolIdMap = new Map<string, string>();
  const normalizeToolId = (rawId: string | undefined): string | null => {
    if (!rawId) return null;
    let mapped = toolIdMap.get(rawId);
    if (!mapped) {
      mapped = `tool_call_${toolIdMap.size + 1}`;
      toolIdMap.set(rawId, mapped);
    }
    return mapped;
  };

  const reqObj =
    params.requestBody && typeof params.requestBody === 'object' && !Array.isArray(params.requestBody)
      ? (params.requestBody as Record<string, unknown>)
      : null;

  const responseFormat =
    params.responseFormat !== undefined
      ? params.responseFormat
      : reqObj?.response_format ?? reqObj?.responseSchema ?? null;
  const toolChoice =
    params.toolChoice !== undefined
      ? params.toolChoice
      : reqObj?.tool_choice ?? reqObj?.toolConfig ?? null;
  const maxTokens =
    params.maxTokens !== undefined
      ? params.maxTokens
      : (reqObj?.max_completion_tokens ?? reqObj?.max_tokens ?? null);
  const reasoningEffort =
    params.reasoningEffort !== undefined
      ? params.reasoningEffort
      : (reqObj?.reasoning_effort ?? reqObj?.reasoning ?? reqObj?.thinking ?? null);
  const seed =
    params.seed !== undefined ? params.seed : (reqObj?.seed ?? null);

  const canonicalPayload = canonicalize({
    provider: params.provider,
    endpoint: params.endpoint.split('?')[0],
    model: params.model,
    systemPrompt: params.systemPrompt,
    messages: params.messages.map((m) => ({
      role: m.role,
      content: m.content,
      name: m.name ?? null,
      toolCallId: normalizeToolId(m.toolCallId),
      toolCalls:
        m.toolCalls?.map((tc) => ({
          id: normalizeToolId(tc.id),
          name: tc.name,
          arguments: canonicalizeJsonString(tc.arguments),
        })) ?? null,
    })),
    tools: params.tools.map((t) => ({
      name: t.name,
      description: t.description ?? null,
      parameters: t.parameters ?? null,
    })),
    temperature: params.temperature,
    stream: params.stream,
    ...(responseFormat !== null ? { responseFormat } : {}),
    ...(toolChoice !== null ? { toolChoice } : {}),
    ...(maxTokens !== null ? { maxTokens } : {}),
    ...(reasoningEffort !== null ? { reasoningEffort } : {}),
    ...(seed !== null ? { seed } : {}),
  });

  return createHash('sha256')
    .update(JSON.stringify(canonicalPayload))
    .digest('hex');
}
