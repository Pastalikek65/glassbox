import type { Provider, RoutingConfig } from './types.js';

export const DEFAULT_ROUTING_CONFIG: RoutingConfig = {
  enabled: false,
  aliases: {
    fast: 'gpt-4.1-mini',
    smart: 'gpt-4.1',
    cheap: 'gpt-4.1-nano',
    claude: 'claude-3-7-sonnet',
  },
  fallbackChains: {
    'gpt-4.1': ['gpt-4o', 'gpt-4.1-mini'],
    'claude-3-7-sonnet': ['claude-sonnet-4-5', 'claude-3-5-sonnet'],
    'gemini-2.5-pro': ['gemini-2.5-flash'],
  },
  maxRetries: 1,
  retryDelayMs: 350,
  smartCostRouting: false,
  smartCostThresholdTokens: 300,
  smartCostTargetModel: 'gpt-4.1-mini',
};

export interface RouteDecision {
  originalModel: string;
  resolvedModel: string;
  reason: 'direct' | 'alias' | 'smart_cost';
  fallbackModels: string[];
}

export function resolveModelRoute(
  model: string,
  estimatedInputTokens: number,
  hasTools: boolean,
  config: RoutingConfig,
): RouteDecision {
  const originalModel = (model || '').trim();
  if (!config.enabled || !originalModel) {
    return {
      originalModel,
      resolvedModel: originalModel,
      reason: 'direct',
      fallbackModels: [],
    };
  }

  let resolvedModel = originalModel;
  let reason: RouteDecision['reason'] = 'direct';

  // 1. Exact alias resolution (case-insensitive)
  const lower = originalModel.toLowerCase();
  for (const [alias, target] of Object.entries(config.aliases || {})) {
    if (alias.trim().toLowerCase() === lower && target.trim()) {
      resolvedModel = target.trim();
      reason = 'alias';
      break;
    }
  }

  // 2. Smart cost routing: auto-downgrade short, non-tool prompts on expensive frontier models
  if (
    config.smartCostRouting &&
    !hasTools &&
    estimatedInputTokens > 0 &&
    estimatedInputTokens <= Math.max(50, config.smartCostThresholdTokens) &&
    config.smartCostTargetModel &&
    isFrontierExpensiveModel(resolvedModel) &&
    resolvedModel.toLowerCase() !== config.smartCostTargetModel.toLowerCase()
  ) {
    resolvedModel = config.smartCostTargetModel.trim();
    reason = 'smart_cost';
  }

  // 3. Collect fallback chain for resolved (or original) model
  const fallbackSet = new Set<string>();
  const chains = config.fallbackChains || {};
  for (const key of [resolvedModel, originalModel]) {
    const list = chains[key];
    if (Array.isArray(list)) {
      for (const candidate of list) {
        const clean = candidate.trim();
        if (clean && clean !== resolvedModel) {
          fallbackSet.add(clean);
        }
      }
    }
  }

  return {
    originalModel,
    resolvedModel,
    reason,
    fallbackModels: Array.from(fallbackSet),
  };
}

function isFrontierExpensiveModel(model: string): boolean {
  const m = model.toLowerCase();
  return (
    m === 'gpt-4.1' ||
    m === 'gpt-4o' ||
    (m.startsWith('gpt-5') && !m.includes('mini') && !m.includes('nano')) ||
    /^o[134](-pro)?($|-\d)/.test(m) ||
    m.includes('opus') ||
    m.includes('sonnet') ||
    m.includes('gemini-2.5-pro') ||
    m.includes('gemini-3-pro')
  );
}

export function isRetryableHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

export function rewriteRequestBodyModel(body: unknown, nextModel: string): unknown {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return body;
  }
  const obj = body as Record<string, unknown>;
  if ('model' in obj || nextModel) {
    return { ...obj, model: nextModel };
  }
  return body;
}

export function rewriteGeminiEndpointModel(pathname: string, nextModel: string): string {
  if (!nextModel) return pathname;
  return pathname.replace(/(\/models\/)([^/:?]+)/i, `$1${encodeURIComponent(nextModel)}`);
}

export function isSameProtocolProvider(a: Provider, b: Provider): boolean {
  if (a === b) return true;
  const openAiCompat = new Set<Provider>(['openai', 'ollama', 'custom']);
  return openAiCompat.has(a) && openAiCompat.has(b);
}

export function inferProviderFromModelName(model: string, currentProvider: Provider): Provider {
  const m = model.toLowerCase();
  if (m.startsWith('claude')) return 'anthropic';
  if (m.startsWith('gemini')) return 'gemini';
  if (m.startsWith('gpt-') || /^o[134](-|$)/.test(m)) return 'openai';
  if (m.includes(':') || /^(llama|qwen|mistral|phi)/.test(m)) return 'ollama';
  return currentProvider;
}
