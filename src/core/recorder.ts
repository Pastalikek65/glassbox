import { createHash } from 'node:crypto';
import type { NormalizedMessage, Provider, ToolDefinition } from './types.js';

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[key] = canonicalize((value as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return value;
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
}): string {
  const canonicalPayload = canonicalize({
    provider: params.provider,
    endpoint: params.endpoint.split('?')[0],
    model: params.model,
    systemPrompt: params.systemPrompt,
    messages: params.messages.map((m) => ({
      role: m.role,
      content: m.content,
      name: m.name ?? null,
      toolCallId: m.toolCallId ?? null,
      toolCalls: m.toolCalls?.map((tc) => ({ name: tc.name, arguments: tc.arguments })) ?? null,
    })),
    tools: params.tools.map((t) => ({
      name: t.name,
      description: t.description ?? null,
      parameters: t.parameters ?? null,
    })),
    temperature: params.temperature,
    stream: params.stream,
  });

  return createHash('sha256')
    .update(JSON.stringify(canonicalPayload))
    .digest('hex');
}
