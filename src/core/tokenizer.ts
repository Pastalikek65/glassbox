import { getContextLimit } from './pricing.js';
import type {
  ContextBreakdown,
  DiagnosticWarning,
  NormalizedMessage,
  Provider,
  ToolDefinition,
} from './types.js';

/**
 * Fast deterministic BPE-like token estimator.
 * Averages ~3.7 chars per token for mixed English prose and JSON/code payloads.
 */
export function estimateTokens(text: string | undefined | null): number {
  if (!text) return 0;
  const trimmed = text.trim();
  if (!trimmed) return 0;

  // Approximate tokens using word boundaries + punctuation density
  const words = trimmed.split(/\s+/).length;
  const charEstimate = Math.ceil(trimmed.length / 3.7);
  const wordEstimate = Math.ceil(words * 1.32);
  return Math.max(1, Math.round((charEstimate + wordEstimate) / 2));
}

export function estimateJsonTokens(value: unknown): number {
  if (value === undefined || value === null) return 0;
  if (typeof value === 'string') return estimateTokens(value);
  try {
    return estimateTokens(JSON.stringify(value));
  } catch {
    return 0;
  }
}

export interface ContextAnalysisResult {
  breakdown: ContextBreakdown;
  warnings: DiagnosticWarning[];
}

export function analyzeContext(params: {
  systemPrompt: string;
  messages: NormalizedMessage[];
  tools: ToolDefinition[];
  model: string;
  provider?: Provider;
  reportedInputTokens?: number;
  costUsd?: number;
  outputText?: string;
  outputToolCallsCount?: number;
  redactionCount?: number;
}): ContextAnalysisResult {
  const {
    systemPrompt,
    messages,
    tools,
    model,
    provider,
    reportedInputTokens = 0,
    costUsd = 0,
    outputText,
    outputToolCallsCount = 0,
    redactionCount = 0,
  } = params;

  let systemTokens = estimateTokens(systemPrompt);
  const toolSchemaTokens = tools.length > 0 ? estimateJsonTokens(tools) : 0;

  let toolOutputTokens = 0;
  let historyTokens = 0;
  let currentUserTokens = 0;

  // Find last user message index so we can separate current turn from prior history
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'user') {
      lastUserIdx = i;
      break;
    }
  }

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg) continue;

    const msgTokens =
      estimateTokens(msg.content) +
      (msg.toolCalls && msg.toolCalls.length > 0 ? estimateJsonTokens(msg.toolCalls) : 0) +
      4; // message framing overhead

    if (msg.role === 'system') {
      systemTokens += msgTokens;
    } else if (msg.role === 'tool') {
      toolOutputTokens += msgTokens;
    } else if (i === lastUserIdx) {
      currentUserTokens += msgTokens;
    } else {
      historyTokens += msgTokens;
    }
  }

  const estimatedTotal =
    systemTokens + toolSchemaTokens + historyTokens + toolOutputTokens + currentUserTokens;

  // Scale proportional buckets if provider reported exact prompt token count
  if (reportedInputTokens > 0 && estimatedTotal > 0) {
    const ratio = reportedInputTokens / estimatedTotal;
    systemTokens = Math.round(systemTokens * ratio);
    const scaledTools = Math.round(toolSchemaTokens * ratio);
    historyTokens = Math.round(historyTokens * ratio);
    toolOutputTokens = Math.round(toolOutputTokens * ratio);
    currentUserTokens = Math.max(
      0,
      reportedInputTokens - systemTokens - scaledTools - historyTokens - toolOutputTokens,
    );
    const totalInputTokens = reportedInputTokens;
    const contextLimit = getContextLimit(model, provider);
    const utilizationPct =
      contextLimit > 0 ? Math.min(100, Math.round((totalInputTokens / contextLimit) * 1000) / 10) : 0;

    const breakdown: ContextBreakdown = {
      systemTokens,
      toolSchemaTokens: scaledTools,
      historyTokens,
      toolOutputTokens,
      currentUserTokens,
      totalInputTokens,
      contextLimit,
      utilizationPct,
    };

    return {
      breakdown,
      warnings: detectWarnings(breakdown, messages, costUsd, outputText, outputToolCallsCount, redactionCount),
    };
  }

  const totalInputTokens = estimatedTotal;
  const contextLimit = getContextLimit(model, provider);
  const utilizationPct =
    contextLimit > 0 ? Math.min(100, Math.round((totalInputTokens / contextLimit) * 1000) / 10) : 0;

  const breakdown: ContextBreakdown = {
    systemTokens,
    toolSchemaTokens,
    historyTokens,
    toolOutputTokens,
    currentUserTokens,
    totalInputTokens,
    contextLimit,
    utilizationPct,
  };

  return {
    breakdown,
    warnings: detectWarnings(breakdown, messages, costUsd, outputText, outputToolCallsCount, redactionCount),
  };
}

function detectWarnings(
  breakdown: ContextBreakdown,
  messages: NormalizedMessage[],
  costUsd: number,
  outputText?: string,
  outputToolCallsCount = 0,
  redactionCount = 0,
): DiagnosticWarning[] {
  const warnings: DiagnosticWarning[] = [];
  const total = Math.max(1, breakdown.totalInputTokens);

  // 1. Tool Schema Bloat (> 30% of prompt and >= 500 tokens)
  const toolSchemaRatio = breakdown.toolSchemaTokens / total;
  if (breakdown.toolSchemaTokens >= 500 && toolSchemaRatio > 0.3) {
    const pct = Math.round(toolSchemaRatio * 100);
    warnings.push({
      code: 'TOOL_SCHEMA_BLOAT',
      severity: pct >= 50 ? 'critical' : 'warn',
      title: `Tool definitions consume ${pct}% of prompt`,
      detail: `${breakdown.toolSchemaTokens.toLocaleString()} tokens are spent on static tool JSON schemas every turn.`,
      recommendation:
        'Lazy-load infrequently used tool schemas or trim verbose parameter descriptions to reduce recurring token burn.',
      metricValue: pct,
    });
  }

  // 2. Tool Output Bloat (> 45% of prompt and >= 1200 tokens)
  const toolOutputRatio = breakdown.toolOutputTokens / total;
  if (breakdown.toolOutputTokens >= 1200 && toolOutputRatio > 0.45) {
    const pct = Math.round(toolOutputRatio * 100);
    warnings.push({
      code: 'TOOL_OUTPUT_BLOAT',
      severity: pct >= 65 ? 'critical' : 'warn',
      title: `Uncompressed tool outputs occupy ${pct}% of context`,
      detail: `${breakdown.toolOutputTokens.toLocaleString()} tokens come from raw tool responses in message history.`,
      recommendation:
        'Truncate or summarize large file reads, logs, and search results before appending them to the agent context.',
      metricValue: pct,
    });
  }

  // 3. Context Window Pressure (> 75% utilization)
  if (breakdown.utilizationPct >= 75) {
    warnings.push({
      code: 'CONTEXT_PRESSURE',
      severity: breakdown.utilizationPct >= 90 ? 'critical' : 'warn',
      title: `Context window at ${breakdown.utilizationPct}% capacity`,
      detail: `${breakdown.totalInputTokens.toLocaleString()} / ${breakdown.contextLimit.toLocaleString()} tokens used.`,
      recommendation:
        'Compact older conversation turns or summarize completed sub-tasks to avoid silent truncation and quality degradation.',
      metricValue: breakdown.utilizationPct,
    });
  }

  // 4. Repeated Identical Tool Call Loop
  const signatureCounts = new Map<string, { count: number; name: string }>();
  for (const msg of messages) {
    if (msg.role === 'assistant' && msg.toolCalls) {
      for (const tc of msg.toolCalls) {
        const normalizedArgs = tc.arguments.replace(/\s+/g, '');
        const sig = `${tc.name}::${normalizedArgs}`;
        const existing = signatureCounts.get(sig);
        if (existing) {
          existing.count += 1;
        } else {
          signatureCounts.set(sig, { count: 1, name: tc.name });
        }
      }
    }
  }

  for (const entry of signatureCounts.values()) {
    if (entry.count >= 2) {
      warnings.push({
        code: 'REPEATED_TOOL_LOOP',
        severity: entry.count >= 3 ? 'critical' : 'warn',
        title: `Repeated tool call loop detected (${entry.name} x${entry.count})`,
        detail: `The agent invoked "${entry.name}" with identical arguments ${entry.count} times in the same context.`,
        recommendation:
          'Inspect tool error output or add cycle-breaking guardrails and step budgets in your agent loop.',
        metricValue: entry.count,
      });
    }
  }

  // 5. High Cost Call (>= $0.10)
  if (costUsd >= 0.1) {
    warnings.push({
      code: 'HIGH_COST_CALL',
      severity: costUsd >= 0.5 ? 'critical' : 'warn',
      title: `High single-call cost ($${costUsd.toFixed(4)})`,
      detail: `This single LLM turn cost $${costUsd.toFixed(4)}.`,
      recommendation:
        'Consider routing classification/extraction steps to a smaller model or enabling prompt caching.',
      metricValue: costUsd,
    });
  }

  // 6. Empty Response (no text and no tool calls when status is otherwise normal)
  if (
    outputText !== undefined &&
    outputText.trim().length === 0 &&
    outputToolCallsCount === 0
  ) {
    warnings.push({
      code: 'EMPTY_RESPONSE',
      severity: 'warn',
      title: 'Model returned an empty response',
      detail: 'No assistant text or tool calls were produced by the model.',
      recommendation:
        'Check stop reasons, safety filters, or max_tokens limits (reasoning models may consume the entire token budget thinking).',
    });
  }

  // 7. PII Detected & Redacted
  if (redactionCount > 0) {
    warnings.push({
      code: 'PII_DETECTED',
      severity: 'info',
      title: `Redacted ${redactionCount} sensitive value${redactionCount > 1 ? 's' : ''}`,
      detail: 'Glassbox masked credentials or personal data before persisting this trace locally.',
      recommendation:
        'Strip secrets and customer PII upstream before sending payloads to external LLM providers.',
      metricValue: redactionCount,
    });
  }

  return warnings;
}
