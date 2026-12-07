import { resolveModelPricing } from './pricing.js';
import { estimateJsonTokens, estimateTokens } from './tokenizer.js';
import type {
  CacheBreakAnalysis,
  DiagnosticWarning,
  NormalizedMessage,
  ToolDefinition,
  TraceRecord,
} from './types.js';

const ISO_TIMESTAMP_RE = /\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}(:\d{2})?(\.\d+)?(Z|[+-]\d{2}:?\d{2})?/i;
const RFC2822_DATE_RE = /\b(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),?\s+\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{4}\b/i;
const NUMERIC_DATE_RE = /\b\d{1,2}[/-]\d{1,2}[/-]\d{2,4}\b/;
const CLOCK_TIME_RE = /\b(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?\b/;
const UNIX_EPOCH_RE = /(?:timestamp|epoch|unix|now|ts)\s*[:=]\s*1\d{9,12}\b/i;
const TIME_LABEL_RE = /(current\s+(time|date|timestamp)|timestamp|now\s*[:=]|date\s*[:=]|today\s*[:=])/i;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i;
const REQUEST_ID_RE = /(request[_-]?id|trace[_-]?id|session[_-]?nonce|correlation[_-]?id|run[_-]?id|nonce)\s*[:=]/i;

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeValue);
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[k];
      if (v !== undefined) sorted[k] = canonicalizeValue(v);
    }
    return sorted;
  }
  return value;
}

function canonicalToolString(tool: ToolDefinition): string {
  return JSON.stringify(
    canonicalizeValue({
      name: tool.name,
      description: tool.description ?? '',
      parameters: tool.parameters ?? null,
    }),
  );
}

function estimateMessagesTokens(messages: NormalizedMessage[]): number {
  let sum = 0;
  for (const m of messages) {
    sum += estimateTokens(m.content) + (m.toolCalls?.length ? estimateJsonTokens(m.toolCalls) : 0) + 4;
  }
  return sum;
}

function computeWastedMetrics(
  curr: TraceRecord,
  rawInvalidatedTokens: number,
  sharedPrefixTokens: number,
): { wastedTokens: number; estimatedWastedUsd: number } {
  const actualCached = Math.max(0, curr.cachedTokens || 0);
  const residualCached = Math.max(0, actualCached - sharedPrefixTokens);
  const wastedTokens = Math.max(1, Math.round(rawInvalidatedTokens - residualCached));

  const pricing = resolveModelPricing(curr.model, curr.provider);
  const perTokenDelta = Math.max(0, pricing.inputPer1M - pricing.cachedInputPer1M) / 1_000_000;
  const estimatedWastedUsd = Math.round(wastedTokens * perTokenDelta * 1_000_000) / 1_000_000;
  return { wastedTokens, estimatedWastedUsd };
}

function hasTimestampPattern(text: string): boolean {
  return (
    ISO_TIMESTAMP_RE.test(text) ||
    RFC2822_DATE_RE.test(text) ||
    NUMERIC_DATE_RE.test(text) ||
    CLOCK_TIME_RE.test(text) ||
    UNIX_EPOCH_RE.test(text) ||
    TIME_LABEL_RE.test(text)
  );
}

function detectToolSchemaBreak(
  prev: TraceRecord,
  curr: TraceRecord,
): CacheBreakAnalysis | null {
  if (prev.tools.length === 0 || curr.tools.length === 0) return null;

  const prevSerialized = prev.tools.map(canonicalToolString);
  const currSerialized = curr.tools.map(canonicalToolString);

  if (
    prevSerialized.length === currSerialized.length &&
    prevSerialized.every((s, i) => s === currSerialized[i])
  ) {
    return null;
  }

  // Find first diverging tool index
  let firstDiffIdx = 0;
  const minTools = Math.min(prevSerialized.length, currSerialized.length);
  while (firstDiffIdx < minTools && prevSerialized[firstDiffIdx] === currSerialized[firstDiffIdx]) {
    firstDiffIdx++;
  }

  // Check if it's purely a reordering of identical tool definitions
  const prevSorted = [...prevSerialized].sort();
  const currSorted = [...currSerialized].sort();
  const isPureReorder =
    prevSorted.length === currSorted.length &&
    prevSorted.every((s, i) => s === currSorted[i]);

  const sharedTools = curr.tools.slice(0, firstDiffIdx);
  const invalidatedTools = curr.tools.slice(firstDiffIdx);
  const sharedPrefixTokens = estimateJsonTokens(sharedTools);
  const sharedPrefixChars = prevSerialized.slice(0, firstDiffIdx).join(',').length;

  // Tool schema sits before system + messages in KV prefix, so breaking tools invalidates downstream too
  const sharedMsgCount = Math.min(prev.messages.length, curr.messages.length);
  const downstreamTokens =
    estimateJsonTokens(invalidatedTools) +
    estimateTokens(curr.systemPrompt) +
    estimateMessagesTokens(curr.messages.slice(0, sharedMsgCount));

  if (downstreamTokens < 30) return null;

  const prevName = prev.tools[firstDiffIdx]?.name ?? '(none)';
  const currName = curr.tools[firstDiffIdx]?.name ?? '(none)';
  const { wastedTokens, estimatedWastedUsd } = computeWastedMetrics(
    curr,
    downstreamTokens,
    sharedPrefixTokens,
  );

  if (isPureReorder) {
    return {
      brokeCache: true,
      previousTraceId: prev.id,
      sharedPrefixChars,
      divergeOffset: sharedPrefixChars,
      divergeLine: firstDiffIdx + 1,
      reason: `Tool schema order changed at index ${firstDiffIdx} ("${prevName}" -> "${currName}") — invalidates entire downstream KV prefix cache.`,
      suspectedPattern: 'tool_schema_order',
      wastedTokens,
      estimatedWastedUsd,
      prevSnippet: prev.tools.map((t) => t.name).slice(Math.max(0, firstDiffIdx - 1), firstDiffIdx + 4).join(', '),
      currSnippet: curr.tools.map((t) => t.name).slice(Math.max(0, firstDiffIdx - 1), firstDiffIdx + 4).join(', '),
    };
  }

  // Require at least 40% tool overlap so totally unrelated agent toolsets aren't flagged
  const prevSet = new Set(prev.tools.map((t) => t.name));
  const sharedNames = curr.tools.filter((t) => prevSet.has(t.name)).length;
  const nameOverlap = sharedNames / Math.max(prev.tools.length, curr.tools.length);
  if (nameOverlap < 0.4) return null;

  return {
    brokeCache: true,
    previousTraceId: prev.id,
    sharedPrefixChars,
    divergeOffset: sharedPrefixChars,
    divergeLine: firstDiffIdx + 1,
    reason: `Tool schema mutated at index ${firstDiffIdx} ("${currName}") — invalidates tool + system + message KV cache prefix.`,
    suspectedPattern: 'tool_schema_edit',
    wastedTokens,
    estimatedWastedUsd,
    prevSnippet: (prevSerialized[firstDiffIdx] ?? '(removed)').slice(0, 120),
    currSnippet: (currSerialized[firstDiffIdx] ?? '(added)').slice(0, 120),
  };
}

function detectMessagePrefixBreak(
  prev: TraceRecord,
  curr: TraceRecord,
): CacheBreakAnalysis | null {
  // Need at least 2 messages in prev and curr so we can verify conversation continuity
  if (prev.messages.length < 1 || curr.messages.length < 2) return null;

  const prefixLen = Math.min(prev.messages.length, curr.messages.length - 1);
  if (prefixLen < 1) return null;

  const serializeMsg = (m: NormalizedMessage): string =>
    `${m.role}:${m.name ?? ''}:${m.content}:${m.toolCalls ? JSON.stringify(m.toolCalls) : ''}`;

  let firstDiffIdx = -1;
  for (let i = 0; i < prefixLen; i++) {
    if (serializeMsg(prev.messages[i]!) !== serializeMsg(curr.messages[i]!)) {
      firstDiffIdx = i;
      break;
    }
  }
  if (firstDiffIdx === -1) return null;

  const pm = prev.messages[firstDiffIdx]!;
  const cm = curr.messages[firstDiffIdx]!;
  if (pm.role !== cm.role) return null;

  // Verify this is an in-place prefix mutation (either high text similarity or later shared turns match)
  const pText = pm.content || '';
  const cText = cm.content || '';
  const maxLen = Math.max(pText.length, cText.length);
  let pPrefix = 0;
  const minLen = Math.min(pText.length, cText.length);
  while (pPrefix < minLen && pText[pPrefix] === cText[pPrefix]) pPrefix++;
  let pSuffix = 0;
  while (
    pSuffix < minLen - pPrefix &&
    pText[pText.length - 1 - pSuffix] === cText[cText.length - 1 - pSuffix]
  ) {
    pSuffix++;
  }
  const msgOverlap = maxLen > 0 ? (pPrefix + pSuffix) / maxLen : 0;

  let laterExactMatch = false;
  for (let j = firstDiffIdx + 1; j < prefixLen; j++) {
    if (serializeMsg(prev.messages[j]!) === serializeMsg(curr.messages[j]!)) {
      laterExactMatch = true;
      break;
    }
  }

  if (msgOverlap < 0.55 && !laterExactMatch) return null;

  const sharedPrefixTokens =
    estimateJsonTokens(curr.tools) +
    estimateTokens(curr.systemPrompt) +
    estimateMessagesTokens(curr.messages.slice(0, firstDiffIdx));
  const invalidatedTokens = estimateMessagesTokens(curr.messages.slice(firstDiffIdx, prefixLen));
  if (invalidatedTokens < 25) return null;

  const snippetStart = Math.max(0, pPrefix - 40);
  const prevSnippet = pText.slice(snippetStart, Math.min(pText.length, pPrefix + 80)).trim();
  const currSnippet = cText.slice(snippetStart, Math.min(cText.length, pPrefix + 80)).trim();

  const { wastedTokens, estimatedWastedUsd } = computeWastedMetrics(
    curr,
    invalidatedTokens,
    sharedPrefixTokens,
  );

  return {
    brokeCache: true,
    previousTraceId: prev.id,
    sharedPrefixChars: pPrefix,
    divergeOffset: pPrefix,
    divergeLine: firstDiffIdx + 1,
    reason: `Prior ${cm.role} message #${firstDiffIdx + 1} mutated in-place, invalidating downstream conversation KV cache.`,
    suspectedPattern: 'message_prefix',
    wastedTokens,
    estimatedWastedUsd,
    prevSnippet,
    currSnippet,
  };
}

function isMcpRpcTrace(t: TraceRecord): boolean {
  return t.provider === 'mcp' && t.model.startsWith('mcp:');
}

/**
 * Compares two sequential turns in the same agent session to detect dynamic
 * mutations inside tools, system prompt, or shared message prefix that silently
 * bust Anthropic / OpenAI / Gemini Prompt Caching.
 */
export function analyzePromptCacheBreak(
  prev: TraceRecord,
  curr: TraceRecord,
): CacheBreakAnalysis | null {
  // Never compare across incompatible models/providers/agents or MCP RPC / errored traces
  if (
    prev.provider !== curr.provider ||
    prev.model !== curr.model ||
    prev.agentName !== curr.agentName ||
    isMcpRpcTrace(prev) ||
    isMcpRpcTrace(curr) ||
    prev.status === 'error' ||
    prev.status === 'chaos_injected' ||
    curr.status === 'error' ||
    curr.status === 'chaos_injected'
  ) {
    return null;
  }

  // 1. Check tool schema order / edits first (tools sit at the front of the KV prefix)
  const toolBreak = detectToolSchemaBreak(prev, curr);
  if (toolBreak) return toolBreak;

  // 2. Check system prompt prefix mutations
  const prevSys = (prev.systemPrompt || '').trim();
  const currSys = (curr.systemPrompt || '').trim();

  if (prevSys.length >= 80 && currSys.length >= 80 && prevSys !== currSys) {
    const maxLen = Math.min(prevSys.length, currSys.length);
    let divergeOffset = 0;
    while (divergeOffset < maxLen && prevSys[divergeOffset] === currSys[divergeOffset]) {
      divergeOffset++;
    }

    let suffixMatch = 0;
    while (
      suffixMatch < maxLen - divergeOffset &&
      prevSys[prevSys.length - 1 - suffixMatch] === currSys[currSys.length - 1 - suffixMatch]
    ) {
      suffixMatch++;
    }

    const overlapRatio = (divergeOffset + suffixMatch) / Math.max(prevSys.length, currSys.length);
    if (overlapRatio >= 0.55) {
      const beforeDivergence = currSys.slice(0, divergeOffset);
      const divergeLine = beforeDivergence.split('\n').length;

      const snippetStart = Math.max(0, divergeOffset - 48);
      const prevSnippet = prevSys
        .slice(snippetStart, Math.min(prevSys.length, divergeOffset + 80))
        .trim();
      const currSnippet = currSys
        .slice(snippetStart, Math.min(currSys.length, divergeOffset + 80))
        .trim();

      let suspectedPattern: CacheBreakAnalysis['suspectedPattern'] = 'dynamic_edit';
      let reason = `System prompt diverged at line ${divergeLine} (char ${divergeOffset}), invalidating downstream KV prefix cache.`;

      if (hasTimestampPattern(prevSnippet) || hasTimestampPattern(currSnippet)) {
        suspectedPattern = 'timestamp';
        reason = `Dynamic timestamp detected at line ${divergeLine} inside system prompt — breaks provider prompt cache on every turn.`;
      } else if (UUID_RE.test(prevSnippet) || UUID_RE.test(currSnippet)) {
        suspectedPattern = 'uuid';
        reason = `Dynamic UUID changed at line ${divergeLine} inside system prompt — invalidates KV prefix cache.`;
      } else if (REQUEST_ID_RE.test(prevSnippet) || REQUEST_ID_RE.test(currSnippet)) {
        suspectedPattern = 'request_id';
        reason = `Per-request ID / nonce mutated at line ${divergeLine} inside system prompt — invalidates KV prefix cache.`;
      }

      const sharedPrefixTokens =
        estimateJsonTokens(curr.tools) + estimateTokens(currSys.slice(0, divergeOffset));
      const invalidatedSysTokens = estimateTokens(currSys.slice(divergeOffset));
      const sharedMsgCount = Math.min(prev.messages.length, curr.messages.length);
      const downstreamMsgTokens = estimateMessagesTokens(curr.messages.slice(0, sharedMsgCount));
      const rawInvalidated = invalidatedSysTokens + downstreamMsgTokens;

      const { wastedTokens, estimatedWastedUsd } = computeWastedMetrics(
        curr,
        rawInvalidated,
        sharedPrefixTokens,
      );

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
  }

  // 3. Check shared conversation message prefix mutations (when tools & system prompt stayed intact)
  if (prevSys === currSys) {
    const msgBreak = detectMessagePrefixBreak(prev, curr);
    if (msgBreak) return msgBreak;
  }

  return null;
}

export function buildCacheBreakWarning(analysis: CacheBreakAnalysis): DiagnosticWarning {
  const recommendation =
    analysis.suspectedPattern === 'tool_schema_order'
      ? 'Sort tool definitions deterministically by name before sending requests so the KV prefix stays identical across turns.'
      : analysis.suspectedPattern === 'tool_schema_edit'
        ? 'Keep tool definitions stable across turns in a session, or place volatile tool additions after a cache_control breakpoint.'
        : analysis.suspectedPattern === 'message_prefix'
          ? 'Keep earlier conversation messages append-only and immutable; place dynamic context in the latest user message.'
          : 'Move dynamic timestamps, UUIDs, and per-request metadata to the final user message or end of the prompt so the static system prefix remains 100% cacheable.';

  return {
    code: 'CACHE_PREFIX_BROKEN',
    severity:
      analysis.wastedTokens >= 500 ||
      analysis.suspectedPattern === 'timestamp' ||
      analysis.suspectedPattern === 'tool_schema_order'
        ? 'warn'
        : 'info',
    title: `Prompt cache busted (${analysis.suspectedPattern} at line ${analysis.divergeLine})`,
    detail: `${analysis.reason} Est. ~${analysis.wastedTokens.toLocaleString()} tokens re-billed uncached (~$${analysis.estimatedWastedUsd.toFixed(5)} wasted on this turn).`,
    recommendation,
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

  // Track last valid turn per (provider, model, agentName) so sub-agents / MCP calls don't pollute comparisons
  const lastByKey = new Map<string, TraceRecord>();

  for (const curr of ordered) {
    if (
      isMcpRpcTrace(curr) ||
      curr.status === 'error' ||
      curr.status === 'chaos_injected'
    ) {
      continue;
    }

    const key = `${curr.provider}::${curr.model}::${curr.agentName}`;
    const prev = lastByKey.get(key);
    lastByKey.set(key, curr);
    if (!prev) continue;

    const hasComparablePrefix =
      ((prev.systemPrompt || '').trim().length >= 80 &&
        (curr.systemPrompt || '').trim().length >= 80) ||
      (prev.tools.length > 0 && curr.tools.length > 0) ||
      (prev.messages.length >= 1 && curr.messages.length >= 2);
    if (!hasComparablePrefix) continue;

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

function hasCacheControlMarker(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const cc = (value as Record<string, unknown>).cache_control;
  return Boolean(cc && typeof cc === 'object' && !Array.isArray(cc));
}

/**
 * Lints Anthropic Messages API request payloads for prompt-caching breakpoint
 * mistakes: exceeding Anthropic's 4-breakpoint maximum or sending large (>= 1024 token)
 * prompts with zero `cache_control` breakpoints.
 */
export function lintAnthropicCacheControl(
  requestBody: unknown,
  estimatedPromptTokens: number,
  model: string,
): DiagnosticWarning[] {
  if (!requestBody || typeof requestBody !== 'object' || Array.isArray(requestBody)) {
    return [];
  }

  const body = requestBody as Record<string, unknown>;
  let cacheControlCount = 0;

  if (hasCacheControlMarker(body)) {
    cacheControlCount++;
  }

  if (Array.isArray(body.system)) {
    for (const block of body.system) {
      if (hasCacheControlMarker(block)) {
        cacheControlCount++;
      }
    }
  }

  if (Array.isArray(body.tools)) {
    for (const tool of body.tools) {
      if (hasCacheControlMarker(tool)) {
        cacheControlCount++;
      }
    }
  }

  if (Array.isArray(body.messages)) {
    for (const rawMsg of body.messages) {
      if (!rawMsg || typeof rawMsg !== 'object') continue;
      const msg = rawMsg as Record<string, unknown>;
      if (!Array.isArray(msg.content)) continue;
      for (const block of msg.content) {
        if (hasCacheControlMarker(block)) {
          cacheControlCount++;
        }
      }
    }
  }

  const warnings: DiagnosticWarning[] = [];

  if (cacheControlCount > 4) {
    warnings.push({
      code: 'CACHE_CONTROL_INVALID',
      severity: 'critical',
      title: `Too many Anthropic cache_control breakpoints (${cacheControlCount}/4 max)`,
      detail: `Request declares ${cacheControlCount} cache_control breakpoints across system, tools, and messages. Anthropic enforces a hard limit of 4 cache breakpoints per request and rejects excess breakpoints with HTTP 400.`,
      recommendation:
        'Reduce to at most 4 cache_control: { "type": "ephemeral" } breakpoints — typically on the last tool definition, the end of your static system prompt, and up to 2 stable conversation turns.',
      metricValue: cacheControlCount,
    });
  } else if (cacheControlCount === 0 && estimatedPromptTokens >= 1024) {
    const pricing = resolveModelPricing(model, 'anthropic');
    const perTokenSavings = Math.max(0, pricing.inputPer1M - pricing.cachedInputPer1M) / 1_000_000;
    const estimatedSavingsUsd =
      Math.round(estimatedPromptTokens * perTokenSavings * 1_000_000) / 1_000_000;

    warnings.push({
      code: 'CACHE_CONTROL_MISSED',
      severity: 'warn',
      title: `Anthropic prompt caching disabled (~${Math.round(estimatedPromptTokens).toLocaleString()} input tokens)`,
      detail: `Request sends ~${Math.round(estimatedPromptTokens).toLocaleString()} prompt tokens to ${model || 'Claude'} with zero cache_control breakpoints. Enabling ephemeral prompt caching could save ~$${estimatedSavingsUsd.toFixed(5)} per turn on cache hits.`,
      recommendation:
        'Add cache_control: { "type": "ephemeral" } to the final block of your system array or last tool definition so Anthropic caches the shared prompt prefix.',
      metricValue: estimatedSavingsUsd,
    });
  }

  return warnings;
}
