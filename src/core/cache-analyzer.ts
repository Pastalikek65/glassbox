import { resolveModelPricing } from './pricing.js';
import { estimateTokens } from './tokenizer.js';
import type {
  CacheBreakAnalysis,
  DiagnosticWarning,
  TraceRecord,
} from './types.js';

const ISO_TIMESTAMP_RE = /\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}(:\d{2})?(\.\d+)?(Z|[+-]\d{2}:?\d{2})?/i;
const TIME_LABEL_RE = /(current\s+(time|date|timestamp)|timestamp|now\s*[:=]|date\s*[:=])/i;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i;
const REQUEST_ID_RE = /(request[_-]?id|trace[_-]?id|session[_-]?nonce|correlation[_-]?id|run[_-]?id)\s*[:=]/i;

/**
 * Compares two sequential turns in the same agent session to detect dynamic
 * mutations inside the static system prompt prefix that silently bust
 * Anthropic / OpenAI / Gemini Prompt Caching.
 */
export function analyzePromptCacheBreak(
  prev: TraceRecord,
  curr: TraceRecord,
): CacheBreakAnalysis | null {
  const prevSys = (prev.systemPrompt || '').trim();
  const currSys = (curr.systemPrompt || '').trim();

  // Prompt caching only kicks in on substantial prefixes; ignore tiny system prompts
  if (prevSys.length < 80 || currSys.length < 80) {
    return null;
  }

  // Exact match -> cache prefix intact
  if (prevSys === currSys) {
    return null;
  }

  // Check how much of the two system prompts actually share structure.
  // If two completely unrelated prompts happen to share a session, don't flag as cache-busting.
  const maxLen = Math.min(prevSys.length, currSys.length);
  let divergeOffset = 0;
  while (divergeOffset < maxLen && prevSys[divergeOffset] === currSys[divergeOffset]) {
    divergeOffset++;
  }

  // Also check suffix similarity so a dynamic token near the start of a long prompt is still detected!
  let suffixMatch = 0;
  while (
    suffixMatch < maxLen - divergeOffset &&
    prevSys[prevSys.length - 1 - suffixMatch] === currSys[currSys.length - 1 - suffixMatch]
  ) {
    suffixMatch++;
  }

  const overlapRatio = (divergeOffset + suffixMatch) / Math.max(prevSys.length, currSys.length);
  if (overlapRatio < 0.55) {
    // Completely different prompt template, not a subtle cache bust
    return null;
  }

  const beforeDivergence = currSys.slice(0, divergeOffset);
  const divergeLine = beforeDivergence.split('\n').length;

  const snippetStart = Math.max(0, divergeOffset - 24);
  const prevSnippet = prevSys.slice(snippetStart, Math.min(prevSys.length, divergeOffset + 64)).trim();
  const currSnippet = currSys.slice(snippetStart, Math.min(currSys.length, divergeOffset + 64)).trim();

  let suspectedPattern: CacheBreakAnalysis['suspectedPattern'] = 'dynamic_edit';
  let reason = `System prompt diverged at line ${divergeLine} (char ${divergeOffset}), invalidating downstream KV prefix cache.`;

  if (
    ISO_TIMESTAMP_RE.test(prevSnippet) ||
    ISO_TIMESTAMP_RE.test(currSnippet) ||
    TIME_LABEL_RE.test(currSnippet)
  ) {
    suspectedPattern = 'timestamp';
    reason = `Dynamic timestamp detected at line ${divergeLine} inside system prompt — breaks provider prompt cache on every turn.`;
  } else if (UUID_RE.test(prevSnippet) || UUID_RE.test(currSnippet)) {
    suspectedPattern = 'uuid';
    reason = `Dynamic UUID changed at line ${divergeLine} inside system prompt — invalidates KV prefix cache.`;
  } else if (REQUEST_ID_RE.test(prevSnippet) || REQUEST_ID_RE.test(currSnippet)) {
    suspectedPattern = 'request_id';
    reason = `Per-request ID / nonce mutated at line ${divergeLine} inside system prompt — invalidates KV prefix cache.`;
  }

  const invalidatedText = currSys.slice(divergeOffset);
  const wastedTokens = Math.max(
    estimateTokens(invalidatedText),
    Math.round(estimateTokens(currSys) * 0.65),
  );

  const pricing = resolveModelPricing(curr.model, curr.provider);
  const perTokenDelta = Math.max(0, pricing.inputPer1M - pricing.cachedInputPer1M) / 1_000_000;
  const estimatedWastedUsd = Math.round(wastedTokens * perTokenDelta * 1_000_000) / 1_000_000;

  return {
    brokeCache: true,
    previousTraceId: prev.id,
    sharedPrefixChars: divergeOffset,
    divergeOffset,
    divergeLine,
    reason,
    suspectedPattern,
    wastedTokens,
    estimatedWastedUsd,
    prevSnippet,
    currSnippet,
  };
}

export function buildCacheBreakWarning(analysis: CacheBreakAnalysis): DiagnosticWarning {
  return {
    code: 'CACHE_PREFIX_BROKEN',
    severity: analysis.wastedTokens >= 500 || analysis.suspectedPattern === 'timestamp' ? 'warn' : 'info',
    title: `Prompt cache busted (${analysis.suspectedPattern} at line ${analysis.divergeLine})`,
    detail: `${analysis.reason} Est. ~${analysis.wastedTokens.toLocaleString()} tokens re-billed uncached (~$${analysis.estimatedWastedUsd.toFixed(5)} wasted on this turn).`,
    recommendation:
      'Move dynamic timestamps, UUIDs, and per-request metadata to the final user message or end of the prompt so the static system prefix remains 100% cacheable.',
    metricValue: analysis.wastedTokens,
  };
}

export function analyzeSessionCacheHealth(traces: TraceRecord[]): {
  totalChecked: number;
  brokenCount: number;
  totalWastedTokens: number;
  totalWastedUsd: number;
  breaks: Array<{ traceId: string; analysis: CacheBreakAnalysis }>;
} {
  const ordered = [...traces].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  let totalChecked = 0;
  let brokenCount = 0;
  let totalWastedTokens = 0;
  let totalWastedUsd = 0;
  const breaks: Array<{ traceId: string; analysis: CacheBreakAnalysis }> = [];

  for (let i = 1; i < ordered.length; i++) {
    const prev = ordered[i - 1]!;
    const curr = ordered[i]!;
    if ((prev.systemPrompt || '').trim().length < 80 || (curr.systemPrompt || '').trim().length < 80) {
      continue;
    }
    totalChecked++;
    const analysis = analyzePromptCacheBreak(prev, curr);
    if (analysis) {
      brokenCount++;
      totalWastedTokens += analysis.wastedTokens;
      totalWastedUsd += analysis.estimatedWastedUsd;
      breaks.push({ traceId: curr.id, analysis });
    }
  }

  return {
    totalChecked,
    brokenCount,
    totalWastedTokens,
    totalWastedUsd: Math.round(totalWastedUsd * 1_000_000) / 1_000_000,
    breaks,
  };
}
