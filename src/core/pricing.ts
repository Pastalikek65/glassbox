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
  'o1': {
    provider: 'openai',
    inputPer1M: 15.0,
    outputPer1M: 60.0,
    cachedInputPer1M: 7.5,
    contextLimit: 200_000,
  },
  // Anthropic
  'claude-opus-4': {
    provider: 'anthropic',
    inputPer1M: 15.0,
    outputPer1M: 75.0,
    cachedInputPer1M: 1.5,
    contextLimit: 200_000,
  },
  'claude-sonnet-4': {
    provider: 'anthropic',
    inputPer1M: 3.0,
    outputPer1M: 15.0,
    cachedInputPer1M: 0.3,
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
  'gemini-2.5-pro': {
    provider: 'gemini',
    inputPer1M: 1.25,
    outputPer1M: 10.0,
    cachedInputPer1M: 0.3125,
    contextLimit: 1_048_576,
  },
  'gemini-2.5-flash': {
    provider: 'gemini',
    inputPer1M: 0.15,
    outputPer1M: 0.6,
    cachedInputPer1M: 0.0375,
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
    contextLimit: 64_000,
  },
  'deepseek-reasoner': {
    provider: 'custom',
    inputPer1M: 0.55,
    outputPer1M: 2.19,
    cachedInputPer1M: 0.14,
    contextLimit: 64_000,
  },
};

const LOCAL_MODEL_PATTERNS = [
  /^llama/i,
  /^qwen/i,
  /^mistral/i,
  /^codellama/i,
  /^phi/i,
  /^gemma/i,
  /^deepseek-r1:/i,
  /:latest$/i,
  /:[0-9]+b$/i,
];

const DEFAULT_PRICING: ModelPricing = {
  provider: 'custom',
  inputPer1M: 1.0,
  outputPer1M: 4.0,
  cachedInputPer1M: 0.25,
  contextLimit: 128_000,
};

let runtimeCustomPricing: Record<string, ModelPricing> = {};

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
  const normalized = (model || '').trim().toLowerCase();
  if (!normalized) {
    return DEFAULT_PRICING;
  }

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

  if (mergedCustom[normalized]) {
    return mergedCustom[normalized];
  }
  const customKeys = Object.keys(mergedCustom).sort((a, b) => b.length - a.length);
  for (const key of customKeys) {
    if (normalized.startsWith(key)) {
      return mergedCustom[key]!;
    }
  }

  if (
    provider === 'ollama' ||
    provider === 'mcp' ||
    normalized.startsWith('mcp:') ||
    LOCAL_MODEL_PATTERNS.some((re) => re.test(normalized))
  ) {
    return {
      provider: provider === 'mcp' || normalized.startsWith('mcp:') ? 'mcp' : 'ollama',
      inputPer1M: 0,
      outputPer1M: 0,
      cachedInputPer1M: 0,
      contextLimit: 32_768,
    };
  }

  if (MODEL_PRICING[normalized]) {
    return MODEL_PRICING[normalized];
  }

  // Match longest prefix (e.g., "claude-3-7-sonnet-20250219" -> "claude-3-7-sonnet")
  const keys = Object.keys(MODEL_PRICING).sort((a, b) => b.length - a.length);
  for (const key of keys) {
    if (normalized.startsWith(key) || normalized.includes(key)) {
      return MODEL_PRICING[key];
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
  customOverrides?: Record<string, CustomModelPricing>,
): number {
  const pricing = resolveModelPricing(model, provider, customOverrides);
  const safeInput = Math.max(0, inputTokens);
  const safeCached = Math.max(0, Math.min(cachedTokens, safeInput));
  const uncachedInput = safeInput - safeCached;
  const safeOutput = Math.max(0, outputTokens);

  const cost =
    (uncachedInput / 1_000_000) * pricing.inputPer1M +
    (safeCached / 1_000_000) * pricing.cachedInputPer1M +
    (safeOutput / 1_000_000) * pricing.outputPer1M;

  return Math.round(cost * 1_000_000) / 1_000_000;
}
