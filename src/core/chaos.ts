import type { ChaosConfig, Provider } from './types.js';

export const DEFAULT_CHAOS_CONFIG: ChaosConfig = {
  enabled: false,
  failureRate: 0.25,
  statusCodes: [429, 500, 503],
  latencyMs: 0,
  latencyJitterMs: 0,
  corruptStream: false,
};

export interface ChaosDecision {
  delayMs: number;
  injectError: boolean;
  statusCode: number;
  errorBody: unknown;
  errorMessage: string;
}

export function evaluateChaos(
  config: ChaosConfig,
  provider: Provider,
  randomFn: () => number = Math.random,
): ChaosDecision {
  const baseDelay = Math.max(0, config.latencyMs || 0);
  const jitter = Math.max(0, config.latencyJitterMs || 0);
  const delayMs = baseDelay + (jitter > 0 ? Math.floor(randomFn() * jitter) : 0);

  if (!config.enabled || config.failureRate <= 0) {
    return {
      delayMs,
      injectError: false,
      statusCode: 200,
      errorBody: null,
      errorMessage: '',
    };
  }

  const roll = randomFn();
  if (roll >= config.failureRate) {
    return {
      delayMs,
      injectError: false,
      statusCode: 200,
      errorBody: null,
      errorMessage: '',
    };
  }

  const codes = config.statusCodes.length > 0 ? config.statusCodes : [429, 500, 503];
  const idx = Math.min(codes.length - 1, Math.floor(randomFn() * codes.length));
  const statusCode = codes[idx] ?? 429;
  const errorMessage = buildChaosMessage(statusCode);

  return {
    delayMs,
    injectError: true,
    statusCode,
    errorBody: buildProviderErrorEnvelope(provider, statusCode, errorMessage),
    errorMessage,
  };
}

function buildChaosMessage(statusCode: number): string {
  switch (statusCode) {
    case 429:
      return 'Glassbox Chaos Fault: Rate limit exceeded (429 Too Many Requests). Retry with exponential backoff.';
    case 503:
      return 'Glassbox Chaos Fault: Upstream model overloaded (503 Service Unavailable).';
    case 500:
    default:
      return `Glassbox Chaos Fault: Simulated upstream failure (HTTP ${statusCode}).`;
  }
}

export function buildProviderErrorEnvelope(
  provider: Provider,
  statusCode: number,
  message: string,
): unknown {
  if (provider === 'anthropic') {
    return {
      type: 'error',
      error: {
        type: statusCode === 429 ? 'rate_limit_error' : 'overloaded_error',
        message,
      },
    };
  }

  if (provider === 'gemini') {
    return {
      error: {
        code: statusCode,
        message,
        status: statusCode === 429 ? 'RESOURCE_EXHAUSTED' : 'UNAVAILABLE',
      },
    };
  }

  return {
    error: {
      message,
      type: statusCode === 429 ? 'rate_limit_exceeded' : 'server_error',
      code: statusCode === 429 ? 'rate_limit_exceeded' : 'internal_error',
    },
  };
}
