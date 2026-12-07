import type { CustomModelPricing, Provider } from './types.js';

export interface ModelPricing {
  provider: Provider;
  inputPer1M: number;
  outputPer1M: number;
  cachedInputPer1M: number;
  contextLimit: number;
}

export const MODEL_PRICING: Record<string, ModelPricing> = {
  // OpenAI
  'gpt-5': {
    provider: 'openai',
    inputPer1M: 1.25,
    outputPer1M: 10.0,
    cachedInputPer1M: 0.125,
    contextLimit: 400_000,
  },
  'gpt-5-mini': {
    provider: 'openai',
    inputPer1M: 0.25,
    outputPer1M: 2.0,
    cachedInputPer1M: 0.025,
    contextLimit: 400_000,
  },
  'gpt-5-nano': {
    provider: 'openai',
    inputPer1M: 0.05,
    outputPer1M: 0.4,
    cachedInputPer1M: 0.005,
    contextLimit: 400_000,
  },
  'gpt-4.1': {
    provider: 'openai',
    inputPer1M: 2.0,
    outputPer1M: 8.0,
    cachedInputPer1M: 0.5,
    contextLimit: 1_047_576,
  },
  'gpt-4.1-mini': {
    provider: 'openai',
    inputPer1M: 0.4,
    outputPer1M: 1.6,
    cachedInputPer1M: 0.1,
    contextLimit: 1_047_576,
  },
  'gpt-4.1-nano': {
    provider: 'openai',
    inputPer1M: 0.1,
    outputPer1M: 0.4,
    cachedInputPer1M: 0.025,
    contextLimit: 1_047_576,
  },
  'gpt-4o': {
    provider: 'openai',
    inputPer1M: 2.5,
    outputPer1M: 10.0,
    cachedInputPer1M: 1.25,
    contextLimit: 128_000,
  },
  'gpt-4o-mini': {
    provider: 'openai',
    inputPer1M: 0.15,
    outputPer1M: 0.6,
    cachedInputPer1M: 0.075,
    contextLimit: 128_000,
  },
  'o3-pro': {
    provider: 'openai',
    inputPer1M: 20.0,
    outputPer1M: 80.0,
    cachedInputPer1M: 5.0,
    contextLimit: 200_000,
  },
  'o3': {
    provider: 'openai',
    inputPer1M: 2.0,
    outputPer1M: 8.0,
    cachedInputPer1M: 0.5,
    contextLimit: 200_000,
  },
  'o3-mini': {
    provider: 'openai',
    inputPer1M: 1.1,
    outputPer1M: 4.4,
    cachedInputPer1M: 0.55,
    contextLimit: 200_000,
  },
  'o4-mini': {
    provider: 'openai',
    inputPer1M: 1.1,
    outputPer1M: 4.4,
    cachedInputPer1M: 0.275,
    contextLimit: 200_000,
  },
  'o1-pro': {
    provider: 'openai',
    inputPer1M: 150.0,
    outputPer1M: 600.0,
    cachedInputPer1M: 75.0,
    contextLimit: 200_000,
  },
  'o1': {
    provider: 'openai',
    inputPer1M: 15.0,
    outputPer1M: 60.0,
    cachedInputPer1M: 7.5,
    contextLimit: 200_000,
  },
  // Anthropic
  'claude-opus-4-6': {
    provider: 'anthropic',
    inputPer1M: 5.0,
    outputPer1M: 25.0,
    cachedInputPer1M: 0.5,
    contextLimit: 200_000,
  },
  'claude-opus-4-5': {
    provider: 'anthropic',
    inputPer1M: 5.0,
    outputPer1M: 25.0,
    cachedInputPer1M: 0.5,
    contextLimit: 200_000,
  },
  'claude-opus-4-1': {
    provider: 'anthropic',
    inputPer1M: 15.0,
    outputPer1M: 75.0,
    cachedInputPer1M: 1.5,
    contextLimit: 200_000,
  },
  'claude-opus-4': {
    provider: 'anthropic',
    inputPer1M: 15.0,
    outputPer1M: 75.0,
    cachedInputPer1M: 1.5,
    contextLimit: 200_000,
  },
  'claude-sonnet-4-6': {
    provider: 'anthropic',
    inputPer1M: 3.0,
    outputPer1M: 15.0,
    cachedInputPer1M: 0.3,
    contextLimit: 200_000,
  },
  'claude-sonnet-4-5': {
    provider: 'anthropic',
    inputPer1M: 3.0,
    outputPer1M: 15.0,
    cachedInputPer1M: 0.3,
    contextLimit: 200_000,
  },
  'claude-sonnet-4': {
    provider: 'anthropic',
    inputPer1M: 3.0,
    outputPer1M: 15.0,
    cachedInputPer1M: 0.3,
    contextLimit: 200_000,
  },
  'claude-haiku-4-5': {
    provider: 'anthropic',
    inputPer1M: 1.0,
    outputPer1M: 5.0,
    cachedInputPer1M: 0.1,
    contextLimit: 200_000,
  },
  'claude-3-7-sonnet': {
    provider: 'anthropic',
    inputPer1M: 3.0,
    outputPer1M: 15.0,
    cachedInputPer1M: 0.3,
    contextLimit: 200_000,
  },
  'claude-3-5-sonnet': {
    provider: 'anthropic',
    inputPer1M: 3.0,
    outputPer1M: 15.0,
    cachedInputPer1M: 0.3,
    contextLimit: 200_000,
  },
  'claude-3-5-haiku': {
    provider: 'anthropic',
    inputPer1M: 0.8,
    outputPer1M: 4.0,
    cachedInputPer1M: 0.08,
    contextLimit: 200_000,
  },
  // Google Gemini
  'gemini-3-pro': {
    provider: 'gemini',
    inputPer1M: 2.0,
    outputPer1M: 12.0,
    cachedInputPer1M: 0.2,
    contextLimit: 1_048_576,
  },
  'gemini-3-flash': {
    provider: 'gemini',
    inputPer1M: 0.5,
    outputPer1M: 3.0,
    cachedInputPer1M: 0.05,
    contextLimit: 1_048_576,
  },
  'gemini-2.5-pro': {
    provider: 'gemini',
    inputPer1M: 1.25,
    outputPer1M: 10.0,
    cachedInputPer1M: 0.3125,
    contextLimit: 1_048_576,
  },
  'gemini-2.5-flash': {
    provider: 'gemini',
    inputPer1M: 0.3,
    outputPer1M: 2.5,
    cachedInputPer1M: 0.075,
    contextLimit: 1_048_576,
  },
  'gemini-2.5-flash-lite': {
    provider: 'gemini',
    inputPer1M: 0.1,
    outputPer1M: 0.4,
    cachedInputPer1M: 0.025,
    contextLimit: 1_048_576,
  },
  'gemini-2.0-flash': {
    provider: 'gemini',
    inputPer1M: 0.1,
    outputPer1M: 0.4,
    cachedInputPer1M: 0.025,
    contextLimit: 1_048_576,
  },
  // DeepSeek
  'deepseek-chat': {
    provider: 'custom',
    inputPer1M: 0.27,
    outputPer1M: 1.1,
    cachedInputPer1M: 0.07,
    contextLimit: 128_000,
  },
  'deepseek-reasoner': {
    provider: 'custom',
    inputPer1M: 0.55,
    outputPer1M: 2.19,
    cachedInputPer1M: 0.14,
    contextLimit: 128_000,
  },
  // AWS Bedrock (Anthropic Claude & Amazon Nova)
  'anthropic.claude-opus-4-5': {
    provider: 'bedrock',
    inputPer1M: 5.0,
    outputPer1M: 25.0,
    cachedInputPer1M: 0.5,
    contextLimit: 200_000,
  },
  'anthropic.claude-sonnet-4-5': {
    provider: 'bedrock',
    inputPer1M: 3.0,
    outputPer1M: 15.0,
    cachedInputPer1M: 0.3,
    contextLimit: 200_000,
  },
  'anthropic.claude-sonnet-4': {
    provider: 'bedrock',
    inputPer1M: 3.0,
    outputPer1M: 15.0,
    cachedInputPer1M: 0.3,
    contextLimit: 200_000,
  },
  'anthropic.claude-haiku-4-5': {
    provider: 'bedrock',
    inputPer1M: 1.0,
    outputPer1M: 5.0,
    cachedInputPer1M: 0.1,
    contextLimit: 200_000,
  },
  'anthropic.claude-3-7-sonnet': {
    provider: 'bedrock',
    inputPer1M: 3.0,
    outputPer1M: 15.0,
    cachedInputPer1M: 0.3,
    contextLimit: 200_000,
  },
  'anthropic.claude-3-5-sonnet': {
    provider: 'bedrock',
    inputPer1M: 3.0,
    outputPer1M: 15.0,
    cachedInputPer1M: 0.3,
    contextLimit: 200_000,
  },
  'anthropic.claude-3-5-haiku': {
    provider: 'bedrock',
    inputPer1M: 0.8,
    outputPer1M: 4.0,
    cachedInputPer1M: 0.08,
    contextLimit: 200_000,
  },
  'amazon.nova-pro': {
    provider: 'bedrock',
    inputPer1M: 0.8,
    outputPer1M: 3.2,
    cachedInputPer1M: 0.2,
    contextLimit: 300_000,
  },
  'amazon.nova-lite': {
    provider: 'bedrock',
    inputPer1M: 0.06,
    outputPer1M: 0.24,
    cachedInputPer1M: 0.015,
    contextLimit: 300_000,
  },
  'amazon.nova-micro': {
    provider: 'bedrock',
    inputPer1M: 0.035,
    outputPer1M: 0.14,
    cachedInputPer1M: 0.00875,
    contextLimit: 128_000,
  },
};

const OLLAMA_TAG_PATTERNS = [
  /:latest$/i,
  /:[0-9]+(?:\.[0-9]+)?[bm](?:[-_].+)?$/i,
  /:(?:q[0-9]|fp16|bf16|instruct|chat)/i,
  /^deepseek-r1:/i,
];

const DEFAULT_PRICING: ModelPricing = {
  provider: 'custom',
  inputPer1M: 1.0,
  outputPer1M: 4.0,
  cachedInputPer1M: 0.25,
  contextLimit: 128_000,
};

let runtimeCustomPricing: Record<string, ModelPricing> = {};

function normalizeModelKey(raw: string): string {
  let s = (raw || '').trim().toLowerCase();
  // Strip common gateway/provider prefixes (e.g., "openai/gpt-5", "anthropic/claude-sonnet-4.5", "bedrock/...", "models/gemini-2.5-flash")
  s = s.replace(/^(?:openai|anthropic|google|gemini|deepseek|bedrock|azure|models)\//i, '');
  // Strip AWS Bedrock cross-region inference profile prefixes (e.g., "us.", "eu.", "ap.", "global.")
  s = s.replace(/^(?:us|eu|ap|global|au|ca|jp|us-gov)\.(?=[a-z0-9-]+\.)/i, '');
  // Strip AWS Bedrock version / provisioned context suffixes (e.g., "-v1:0", "-v2:0", ":0", ":0:300k")
  s = s.replace(/(?:-v\d+)?:\d+(?::\d+k)?$/i, '');
  // Normalize dot-style Claude versions (e.g., claude-sonnet-4.5 -> claude-sonnet-4-5)
  s = s.replace(/^((?:anthropic\.)?claude-(?:opus|sonnet|haiku)-\d)\.(\d)/i, '$1-$2');
  return s;
}

function matchesModelKey(candidate: string, key: string): boolean {
  if (candidate === key) return true;
  if (!candidate.startsWith(key)) return false;
  const next = candidate[key.length];
  return next === '-' || next === ':' || next === '.' || next === '@' || next === '_';
}

export function setCustomPricingOverrides(
  overrides: Record<string, CustomModelPricing> | undefined,
): void {
  const next: Record<string, ModelPricing> = {};
  if (overrides) {
    for (const [modelKey, val] of Object.entries(overrides)) {
      const k = modelKey.trim().toLowerCase();
      if (!k) continue;
      next[k] = {
        provider: val.provider ?? 'custom',
        inputPer1M: Math.max(0, Number(val.inputPer1M) || 0),
        outputPer1M: Math.max(0, Number(val.outputPer1M) || 0),
        cachedInputPer1M:
          val.cachedInputPer1M !== undefined
            ? Math.max(0, Number(val.cachedInputPer1M) || 0)
            : Math.max(0, Number(val.inputPer1M) || 0) * 0.25,
        contextLimit: Math.max(1024, Number(val.contextLimit) || 128_000),
      };
    }
  }
  runtimeCustomPricing = next;
}

export function getCustomPricingOverrides(): Record<string, ModelPricing> {
  return { ...runtimeCustomPricing };
}

export function listAllModelPricing(): Record<string, ModelPricing> {
  return { ...MODEL_PRICING, ...runtimeCustomPricing };
}

export function resolveModelPricing(
  model: string,
  provider?: Provider,
  customOverrides?: Record<string, CustomModelPricing>,
): ModelPricing {
  const rawNormalized = (model || '').trim().toLowerCase();
  if (!rawNormalized) {
    return DEFAULT_PRICING;
  }
  const normalized = normalizeModelKey(rawNormalized);

  // 1. Check explicit per-call or runtime custom pricing overrides first
  const mergedCustom: Record<string, ModelPricing> = { ...runtimeCustomPricing };
  if (customOverrides) {
    for (const [k, v] of Object.entries(customOverrides)) {
      const nk = k.trim().toLowerCase();
      if (!nk) continue;
      mergedCustom[nk] = {
        provider: v.provider ?? provider ?? 'custom',
        inputPer1M: Math.max(0, Number(v.inputPer1M) || 0),
        outputPer1M: Math.max(0, Number(v.outputPer1M) || 0),
        cachedInputPer1M:
          v.cachedInputPer1M !== undefined
            ? Math.max(0, Number(v.cachedInputPer1M) || 0)
            : Math.max(0, Number(v.inputPer1M) || 0) * 0.25,
        contextLimit: Math.max(1024, Number(v.contextLimit) || 128_000),
      };
    }
  }

  if (mergedCustom[rawNormalized]) {
    return mergedCustom[rawNormalized];
  }
  if (mergedCustom[normalized]) {
    return mergedCustom[normalized];
  }
  const customKeys = Object.keys(mergedCustom).sort((a, b) => b.length - a.length);
  for (const key of customKeys) {
    if (matchesModelKey(rawNormalized, key) || matchesModelKey(normalized, key)) {
      return mergedCustom[key]!;
    }
  }

  // 2. Local Ollama / MCP zero-cost pricing (gated on explicit ollama/mcp provider or Ollama tag syntax)
  const isOllamaTagged =
    (provider === undefined || provider === 'ollama') &&
    OLLAMA_TAG_PATTERNS.some((re) => re.test(rawNormalized));
  if (
    provider === 'ollama' ||
    provider === 'mcp' ||
    rawNormalized.startsWith('mcp:') ||
    isOllamaTagged
  ) {
    return {
      provider: provider === 'mcp' || rawNormalized.startsWith('mcp:') ? 'mcp' : 'ollama',
      inputPer1M: 0,
      outputPer1M: 0,
      cachedInputPer1M: 0,
      contextLimit: 32_768,
    };
  }

  if (MODEL_PRICING[normalized]) {
    return MODEL_PRICING[normalized];
  }

  // 3. Match longest boundary-delimited prefix (e.g., "claude-3-7-sonnet-20250219" -> "claude-3-7-sonnet",
  //    "claude-opus-4-5-20251101" -> "claude-opus-4-5", never matching "o1"/"o3" inside arbitrary words)
  const keys = Object.keys(MODEL_PRICING).sort((a, b) => b.length - a.length);
  for (const key of keys) {
    if (matchesModelKey(normalized, key)) {
      return MODEL_PRICING[key]!;
    }
  }

  return DEFAULT_PRICING;
}

export function getContextLimit(
  model: string,
  provider?: Provider,
  customOverrides?: Record<string, CustomModelPricing>,
): number {
  return resolveModelPricing(model, provider, customOverrides).contextLimit;
}

export function calculateCost(
  model: string,
  inputTokens: number,
  outputTokens: number,
  cachedTokens = 0,
  provider?: Provider,
  customOverridesOrCacheCreation?: Record<string, CustomModelPricing> | number,
  cacheCreationTokens = 0,
): number {
  const customOverrides =
    typeof customOverridesOrCacheCreation === 'object' && customOverridesOrCacheCreation !== null
      ? customOverridesOrCacheCreation
      : undefined;
  const effectiveCacheCreation =
    typeof customOverridesOrCacheCreation === 'number'
      ? customOverridesOrCacheCreation
      : cacheCreationTokens;

  const pricing = resolveModelPricing(model, provider, customOverrides);
  const safeInput = Math.max(0, inputTokens);
  const safeCached = Math.max(0, Math.min(cachedTokens, safeInput));
  const remainingAfterCached = Math.max(0, safeInput - safeCached);
  const safeCreation = Math.max(0, Math.min(effectiveCacheCreation, remainingAfterCached));
  const uncachedInput = Math.max(0, safeInput - safeCached - safeCreation);
  const safeOutput = Math.max(0, outputTokens);
  const cacheWritePer1M = pricing.inputPer1M * 1.25;

  const cost =
    (uncachedInput / 1_000_000) * pricing.inputPer1M +
    (safeCached / 1_000_000) * pricing.cachedInputPer1M +
    (safeCreation / 1_000_000) * cacheWritePer1M +
    (safeOutput / 1_000_000) * pricing.outputPer1M;

  return Math.round(cost * 1_000_000) / 1_000_000;
}
