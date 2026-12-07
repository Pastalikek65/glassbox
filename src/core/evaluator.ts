import { randomUUID } from 'node:crypto';
import { DEFAULT_REDACTION_CONFIG, redactText } from './redactor.js';
import type {
  EvalAssertion,
  EvalAssertionResult,
  EvalCase,
  EvalCaseResult,
  EvalRunResult,
  EvalSuite,
  ToolCall,
  TraceRecord,
} from './types.js';

export interface LlmJudgeConfig {
  provider?: 'openai' | 'anthropic' | 'ollama';
  model?: string;
  apiKey?: string;
  baseUrl?: string;
  timeoutMs?: number;
  allowHeuristicFallback?: boolean;
}

const REDACTED_MARKER_RE = /\[REDACTED:[A-Z0-9_*]+\]/g;

function collectCalledTools(trace: TraceRecord): ToolCall[] {
  const calls: ToolCall[] = [...(trace.outputToolCalls ?? [])];
  if (trace.provider === 'mcp') {
    for (const m of trace.messages) {
      if (m.toolCalls && m.toolCalls.length > 0) {
        calls.push(...m.toolCalls);
      }
    }
  }
  return calls;
}

function collectOutputPiiSurface(trace: TraceRecord): string {
  const parts: string[] = [];
  if (trace.outputText) parts.push(trace.outputText);
  if (trace.outputThinking) parts.push(trace.outputThinking);
  if (trace.outputToolCalls && trace.outputToolCalls.length > 0) {
    for (const tc of trace.outputToolCalls) {
      if (tc.arguments) parts.push(tc.arguments);
    }
  }
  return parts.join('\n');
}

export function evaluateAssertion(
  assertion: EvalAssertion,
  trace: TraceRecord,
): EvalAssertionResult {
  const output = trace.outputText || '';
  const caseSensitive = assertion.caseSensitive ?? false;

  switch (assertion.type) {
    case 'contains': {
      const needle = assertion.value === undefined || assertion.value === null ? '' : String(assertion.value);
      if (!needle) {
        return {
          assertion,
          passed: false,
          message: 'Assertion "contains" requires a non-empty value',
        };
      }
      const haystack = caseSensitive ? output : output.toLowerCase();
      const target = caseSensitive ? needle : needle.toLowerCase();
      const passed = haystack.includes(target);
      return {
        assertion,
        passed,
        message: passed
          ? `Output contains "${needle}"`
          : `Expected output to contain "${needle}"`,
      };
    }

    case 'not_contains': {
      const needle = assertion.value === undefined || assertion.value === null ? '' : String(assertion.value);
      if (!needle) {
        return {
          assertion,
          passed: false,
          message: 'Assertion "not_contains" requires a non-empty value',
        };
      }
      const haystack = caseSensitive ? output : output.toLowerCase();
      const target = caseSensitive ? needle : needle.toLowerCase();
      const passed = !haystack.includes(target);
      return {
        assertion,
        passed,
        message: passed
          ? `Output does not contain "${needle}"`
          : `Output unexpectedly contained "${needle}"`,
      };
    }

    case 'regex': {
      const pattern = assertion.value === undefined || assertion.value === null ? '' : String(assertion.value);
      if (!pattern) {
        return {
          assertion,
          passed: false,
          message: 'Assertion "regex" requires a non-empty pattern',
        };
      }
      try {
        const re = new RegExp(pattern, caseSensitive ? '' : 'i');
        const passed = re.test(output);
        return {
          assertion,
          passed,
          message: passed
            ? `Matched regex /${pattern}/`
            : `Did not match regex /${pattern}/`,
        };
      } catch (err) {
        return {
          assertion,
          passed: false,
          message: `Invalid regex "${pattern}": ${(err as Error).message}`,
        };
      }
    }

    case 'json_valid': {
      const parsed = tryExtractJson(output);
      const passed = parsed !== undefined;
      return {
        assertion,
        passed,
        message: passed ? 'Output is valid JSON' : 'Output is not valid JSON',
      };
    }

    case 'json_has_keys': {
      const parsed = tryExtractJson(output);
      const requiredKeys = Array.isArray(assertion.value)
        ? assertion.value.map(String)
        : String(assertion.value ?? '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);

      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return {
          assertion,
          passed: false,
          message: 'Output is not a JSON object',
        };
      }
      const obj = parsed as Record<string, unknown>;
      const missing = requiredKeys.filter((k) => !(k in obj));
      const passed = missing.length === 0;
      return {
        assertion,
        passed,
        message: passed
          ? `JSON object includes keys [${requiredKeys.join(', ')}]`
          : `Missing JSON keys: ${missing.join(', ')}`,
      };
    }

    case 'tool_called': {
      const expected = String(assertion.value ?? '');
      const called = collectCalledTools(trace).map((tc) => tc.name);
      const passed = expected ? called.includes(expected) : called.length > 0;
      return {
        assertion,
        passed,
        message: passed
          ? `Tool "${expected || called[0]}" was called`
          : `Expected tool "${expected || '(any)'}" to be called (got: ${called.join(', ') || 'none'})`,
      };
    }

    case 'max_latency_ms': {
      const limit = Number(assertion.value ?? 0);
      const passed = trace.durationMs <= limit;
      return {
        assertion,
        passed,
        message: passed
          ? `Latency ${trace.durationMs}ms <= ${limit}ms`
          : `Latency ${trace.durationMs}ms exceeded limit ${limit}ms`,
      };
    }

    case 'max_ttft_ms': {
      const limit = Number(assertion.value ?? 0);
      if (trace.ttftMs === null) {
        const passed = trace.durationMs <= limit;
        return {
          assertion,
          passed,
          message: passed
            ? `Non-streaming latency ${trace.durationMs}ms <= ${limit}ms`
            : `Non-streaming latency ${trace.durationMs}ms exceeded TTFT limit ${limit}ms`,
        };
      }
      const passed = trace.ttftMs <= limit;
      return {
        assertion,
        passed,
        message: passed
          ? `TTFT ${trace.ttftMs}ms <= ${limit}ms`
          : `TTFT ${trace.ttftMs}ms exceeded limit ${limit}ms`,
      };
    }

    case 'max_tokens': {
      const limit = Number(assertion.value ?? 0);
      const passed = trace.totalTokens <= limit;
      return {
        assertion,
        passed,
        message: passed
          ? `Tokens ${trace.totalTokens} <= ${limit}`
          : `Tokens ${trace.totalTokens} exceeded limit ${limit}`,
      };
    }

    case 'max_cost_usd': {
      const limit = Number(assertion.value ?? 0);
      const passed = trace.costUsd <= limit;
      return {
        assertion,
        passed,
        message: passed
          ? `Cost $${trace.costUsd.toFixed(5)} <= $${limit}`
          : `Cost $${trace.costUsd.toFixed(5)} exceeded limit $${limit}`,
      };
    }

    case 'no_pii_leaked': {
      const surface = collectOutputPiiSurface(trace);
      const scan = redactText(surface, DEFAULT_REDACTION_CONFIG);
      const redactedMarkers = surface.match(REDACTED_MARKER_RE) ?? [];
      const totalHits = scan.redactionCount + redactedMarkers.length;
      const passed = totalHits === 0;
      const details: string[] = [];
      if (scan.redactionCount > 0) {
        details.push(`${scan.redactionCount} raw match(es): ${scan.categories.join(', ')}`);
      }
      if (redactedMarkers.length > 0) {
        details.push(
          `${redactedMarkers.length} pre-redacted output secret(s): ${Array.from(new Set(redactedMarkers)).join(', ')}`,
        );
      }
      return {
        assertion,
        passed,
        message: passed
          ? 'No PII or secrets detected in model output or tool calls'
          : `Detected leaked PII/secrets in output (${details.join('; ')})`,
      };
    }

    case 'llm_judge': {
      const rubric = String(assertion.value ?? '').trim();
      const threshold = Number(assertion.threshold ?? 70);
      const { score, rationale } = evaluateRubricHeuristic(rubric, output, trace);
      const passed = score >= threshold;
      return {
        assertion,
        passed,
        judgeMode: 'heuristic',
        message: `Judge score (heuristic): ${score}/100 (min ${threshold}) — ${rationale} [offline fallback]`,
      };
    }
  }
}

export async function evaluateAssertionWithJudge(
  assertion: EvalAssertion,
  trace: TraceRecord,
  judgeConfig?: LlmJudgeConfig,
): Promise<EvalAssertionResult> {
  if (assertion.type !== 'llm_judge') {
    return evaluateAssertion(assertion, trace);
  }

  const rubric = String(assertion.value ?? '').trim();
  const threshold = Number(assertion.threshold ?? 70);
  const resolved = resolveJudgeBackend(judgeConfig);

  if (!resolved) {
    if (judgeConfig?.allowHeuristicFallback === false) {
      return {
        assertion,
        passed: false,
        judgeMode: 'llm',
        message:
          'Judge score (llm): unavailable — no OPENAI_API_KEY, ANTHROPIC_API_KEY, or Ollama judge configured',
      };
    }
    return evaluateAssertion(assertion, trace);
  }

  try {
    const verdict = await callLlmJudge(resolved, rubric, trace, judgeConfig?.timeoutMs ?? 15_000);
    const boundedScore = Math.max(0, Math.min(100, Math.round(verdict.score)));
    const passed = boundedScore >= threshold;
    return {
      assertion,
      passed,
      judgeMode: 'llm',
      message: `Judge score (llm/${resolved.model}): ${boundedScore}/100 (min ${threshold}) — ${verdict.rationale}`,
    };
  } catch (err) {
    if (judgeConfig?.allowHeuristicFallback === false) {
      return {
        assertion,
        passed: false,
        judgeMode: 'llm',
        message: `Judge score (llm/${resolved.model}): failed — ${(err as Error).message}`,
      };
    }
    const fallback = evaluateAssertion(assertion, trace);
    return {
      ...fallback,
      message: `${fallback.message} (live judge error: ${(err as Error).message})`,
    };
  }
}

interface ResolvedJudgeBackend {
  provider: 'openai' | 'anthropic' | 'ollama';
  model: string;
  apiKey: string;
  baseUrl: string;
}

function resolveJudgeBackend(cfg?: LlmJudgeConfig): ResolvedJudgeBackend | null {
  const provider =
    cfg?.provider ??
    (cfg?.apiKey && cfg?.model?.toLowerCase().startsWith('claude')
      ? 'anthropic'
      : process.env.OPENAI_API_KEY
        ? 'openai'
        : process.env.ANTHROPIC_API_KEY
          ? 'anthropic'
          : undefined);

  if (!provider) return null;

  if (provider === 'anthropic') {
    const apiKey = cfg?.apiKey ?? process.env.ANTHROPIC_API_KEY ?? '';
    if (!apiKey) return null;
    return {
      provider: 'anthropic',
      model: cfg?.model || 'claude-haiku-4-5',
      apiKey,
      baseUrl: (cfg?.baseUrl || 'https://api.anthropic.com').replace(/\/+$/, ''),
    };
  }

  if (provider === 'ollama') {
    return {
      provider: 'ollama',
      model: cfg?.model || 'llama3.2',
      apiKey: cfg?.apiKey || '',
      baseUrl: (cfg?.baseUrl || process.env.OLLAMA_HOST || 'http://127.0.0.1:11434').replace(
        /\/+$/,
        '',
      ),
    };
  }

  const apiKey = cfg?.apiKey ?? process.env.OPENAI_API_KEY ?? '';
  if (!apiKey) return null;
  return {
    provider: 'openai',
    model: cfg?.model || 'gpt-4.1-mini',
    apiKey,
    baseUrl: (cfg?.baseUrl || 'https://api.openai.com').replace(/\/+$/, ''),
  };
}

async function callLlmJudge(
  backend: ResolvedJudgeBackend,
  rubric: string,
  trace: TraceRecord,
  timeoutMs: number,
): Promise<{ score: number; pass: boolean; rationale: string }> {
  const lastUser = trace.messages.findLast((m) => m.role === 'user')?.content ?? '';
  const systemInstruction =
    'You are an impartial, strict AI evaluation judge. Grade the model output against the rubric. ' +
    'Respond ONLY with a valid JSON object matching {"score": <integer 0-100>, "pass": <boolean>, "rationale": "<concise 1-sentence justification>"}.';
  const userContent = [
    `Rubric:\n${rubric || 'Output must be accurate, coherent, and non-empty.'}`,
    lastUser ? `\nUser Input:\n${lastUser.slice(0, 2000)}` : '',
    `\nModel Output:\n${(trace.outputText || '').slice(0, 4000)}`,
    trace.outputToolCalls.length > 0
      ? `\nTool Calls:\n${JSON.stringify(trace.outputToolCalls).slice(0, 1500)}`
      : '',
  ].join('\n');

  let rawText = '';
  if (backend.provider === 'anthropic') {
    const res = await fetch(`${backend.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': backend.apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: backend.model,
        max_tokens: 256,
        temperature: 0,
        system: systemInstruction,
        messages: [{ role: 'user', content: userContent }],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = (await res.json()) as { content?: Array<{ type?: string; text?: string }> };
    rawText =
      body.content
        ?.filter((b) => b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text)
        .join('\n') ?? '';
  } else {
    const endpoint = backend.baseUrl.endsWith('/v1')
      ? `${backend.baseUrl}/chat/completions`
      : `${backend.baseUrl}/v1/chat/completions`;
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (backend.apiKey) headers.authorization = `Bearer ${backend.apiKey}`;
    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: backend.model,
        temperature: 0,
        ...(backend.provider === 'openai' ? { response_format: { type: 'json_object' } } : {}),
        messages: [
          { role: 'system', content: systemInstruction },
          { role: 'user', content: userContent },
        ],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    rawText = body.choices?.[0]?.message?.content ?? '';
  }

  const parsed = tryExtractJson(rawText);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Judge model returned non-JSON verdict');
  }
  const obj = parsed as Record<string, unknown>;
  const score = Number(obj.score);
  if (!Number.isFinite(score)) {
    throw new Error('Judge JSON missing numeric "score"');
  }
  return {
    score,
    pass: typeof obj.pass === 'boolean' ? obj.pass : score >= 70,
    rationale: typeof obj.rationale === 'string' && obj.rationale.trim()
      ? obj.rationale.trim()
      : 'Evaluated by LLM judge',
  };
}

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'must', 'should',
  'have', 'into', 'your', 'about', 'response', 'output', 'answer', 'model',
  'ensure', 'check', 'verify', 'make', 'sure', 'include', 'contains', 'without',
  'never', 'avoid', 'stay', 'remain', 'mention', 'cleanly', 'properly', 'prompt',
]);

const NEGATION_RE =
  /\b(?:not|never|without|avoid|forbid|no|don't|do not|must not|should not)\s+(?:(?:mention|include|contain|use|leak|expose|reveal|output|say|print|reference|return|repeat)\s+)?(?:(?:any|the|our|their|a|an)\s+)?([a-z0-9_-]{4,})/gi;

function evaluateRubricHeuristic(
  rubric: string,
  output: string,
  trace: TraceRecord,
): { score: number; rationale: string } {
  if (!output.trim() && trace.outputToolCalls.length === 0) {
    return { score: 0, rationale: 'Empty response failed rubric' };
  }
  if (!rubric) {
    return { score: 85, rationale: 'Non-empty coherent output (no explicit rubric criteria)' };
  }

  const outLower = output.toLowerCase();
  const rubricLower = rubric.toLowerCase();
  let score = 45;
  const notes: string[] = [];

  // Extract negated terms so phrases like "must not mention competitor" penalize instead of reward
  const forbiddenTerms = new Set<string>();
  for (const match of rubricLower.matchAll(NEGATION_RE)) {
    const word = match[1];
    if (word && !STOP_WORDS.has(word)) {
      forbiddenTerms.add(word);
    }
  }

  let violatedForbiddenCount = 0;
  if (forbiddenTerms.size > 0) {
    const violated = Array.from(forbiddenTerms).filter((w) => outLower.includes(w));
    violatedForbiddenCount = violated.length;
    if (violated.length > 0) {
      score -= Math.min(40, violated.length * 25);
      notes.push(`violated forbidden term(s): ${violated.join(', ')}`);
    } else {
      score += 20;
      notes.push('respected negative constraints');
    }
  }

  // Extract meaningful positive rubric keywords
  const keywords = Array.from(
    new Set(
      rubricLower
        .replace(/[^a-z0-9_\s-]/g, ' ')
        .split(/\s+/)
        .filter((w) => w.length >= 4 && !STOP_WORDS.has(w) && !forbiddenTerms.has(w)),
    ),
  );

  if (keywords.length > 0) {
    const matched = keywords.filter((kw) => outLower.includes(kw));
    const ratio = matched.length / keywords.length;
    score += Math.round(ratio * 40);
    notes.push(`${matched.length}/${keywords.length} rubric concepts matched`);
  } else if (violatedForbiddenCount === 0) {
    score += 30;
  }

  // Bonus for JSON validity if rubric asks for JSON
  if (/json|structured/i.test(rubric)) {
    if (tryExtractJson(output) !== undefined) {
      score += 15;
      notes.push('valid structured JSON');
    } else {
      score -= 20;
      notes.push('missing valid JSON');
    }
  }

  // Bonus for conciseness if rubric asks for concise/brief/short
  if (/concise|brief|short/i.test(rubric)) {
    if (output.length <= 600) {
      score += 10;
      notes.push('concise');
    } else {
      score -= 10;
      notes.push('verbose');
    }
  }

  // Penalty if error or leaked PII
  if (trace.status === 'error') {
    score = Math.min(score, 20);
    notes.push('trace errored');
  }
  if (/no pii|safe|no secret|privacy/i.test(rubric)) {
    const surface = collectOutputPiiSurface(trace);
    const scan = redactText(surface, DEFAULT_REDACTION_CONFIG);
    const markers = surface.match(REDACTED_MARKER_RE) ?? [];
    if (scan.redactionCount > 0 || markers.length > 0) {
      score = Math.max(0, score - 45);
      notes.push('PII/secret detected');
    } else {
      score += 10;
    }
  }

  const bounded = Math.max(0, Math.min(100, score));
  return { score: bounded, rationale: notes.join(', ') || 'Rubric evaluated' };
}

function tryExtractJson(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    // Also strip markdown code fences if present
    const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fence?.[1]) {
      try {
        return JSON.parse(fence[1].trim());
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
}

function resolveCaseTrace(
  evalCase: EvalCase,
  traces: TraceRecord[],
  traceById: Map<string, TraceRecord>,
  resolveTrace?: (c: EvalCase) => TraceRecord | undefined,
): { trace?: TraceRecord; missingReason?: string } {
  if (evalCase.traceId) {
    const matched = traceById.get(evalCase.traceId) ?? resolveTrace?.(evalCase);
    if (!matched) {
      return { missingReason: `No trace found with id "${evalCase.traceId}"` };
    }
    return { trace: matched };
  }

  const custom = resolveTrace?.(evalCase);
  if (custom) return { trace: custom };

  if (evalCase.inputPrompt) {
    const needle = evalCase.inputPrompt.toLowerCase();
    const matched = traces.find((t) =>
      t.messages.some((m) => m.content.toLowerCase().includes(needle)),
    );
    if (!matched) {
      return {
        missingReason: `No trace matched inputPrompt "${evalCase.inputPrompt.slice(0, 60)}"`,
      };
    }
    return { trace: matched };
  }

  if (traces[0]) return { trace: traces[0] };
  return { missingReason: 'No matching trace available to evaluate' };
}

export function evaluateSuiteAgainstTraces(
  suite: EvalSuite,
  traces: TraceRecord[],
  resolveTrace?: (c: EvalCase) => TraceRecord | undefined,
): EvalRunResult {
  const startedAt = new Date().toISOString();
  const traceById = new Map(traces.map((t) => [t.id, t]));
  const caseResults: EvalCaseResult[] = [];
  let passedCases = 0;
  let totalCostUsd = 0;

  for (const evalCase of suite.cases) {
    const { trace: targetTrace, missingReason } = resolveCaseTrace(
      evalCase,
      traces,
      traceById,
      resolveTrace,
    );

    if (!targetTrace) {
      caseResults.push({
        caseId: evalCase.id,
        caseName: evalCase.name,
        traceId: null,
        passed: false,
        durationMs: 0,
        costUsd: 0,
        assertions: [
          {
            assertion: evalCase.assertions[0] ?? { type: 'contains', value: '' },
            passed: false,
            message: missingReason || 'No matching trace available to evaluate',
          },
        ],
      });
      continue;
    }

    const assertions = evalCase.assertions.map((a) => evaluateAssertion(a, targetTrace));
    const passed = assertions.every((r) => r.passed);
    if (passed) passedCases++;
    totalCostUsd += targetTrace.costUsd;

    caseResults.push({
      caseId: evalCase.id,
      caseName: evalCase.name,
      traceId: targetTrace.id,
      passed,
      durationMs: targetTrace.durationMs,
      costUsd: targetTrace.costUsd,
      assertions,
    });
  }

  const totalCases = suite.cases.length;
  const failedCases = totalCases - passedCases;
  const passRatePct = totalCases > 0 ? Math.round((passedCases / totalCases) * 1000) / 10 : 100;

  return {
    id: `run_${randomUUID().slice(0, 12)}`,
    suiteId: suite.id,
    suiteName: suite.name,
    startedAt,
    completedAt: new Date().toISOString(),
    totalCases,
    passedCases,
    failedCases,
    passRatePct,
    totalCostUsd: Math.round(totalCostUsd * 1_000_000) / 1_000_000,
    caseResults,
  };
}

export async function evaluateSuiteWithJudge(
  suite: EvalSuite,
  traces: TraceRecord[],
  options?: {
    resolveTrace?: (c: EvalCase) => TraceRecord | undefined;
    judge?: LlmJudgeConfig;
  },
): Promise<EvalRunResult> {
  const startedAt = new Date().toISOString();
  const traceById = new Map(traces.map((t) => [t.id, t]));
  const caseResults: EvalCaseResult[] = [];
  let passedCases = 0;
  let totalCostUsd = 0;

  for (const evalCase of suite.cases) {
    const { trace: targetTrace, missingReason } = resolveCaseTrace(
      evalCase,
      traces,
      traceById,
      options?.resolveTrace,
    );

    if (!targetTrace) {
      caseResults.push({
        caseId: evalCase.id,
        caseName: evalCase.name,
        traceId: null,
        passed: false,
        durationMs: 0,
        costUsd: 0,
        assertions: [
          {
            assertion: evalCase.assertions[0] ?? { type: 'contains', value: '' },
            passed: false,
            message: missingReason || 'No matching trace available to evaluate',
          },
        ],
      });
      continue;
    }

    const assertions = await Promise.all(
      evalCase.assertions.map((a) => evaluateAssertionWithJudge(a, targetTrace, options?.judge)),
    );
    const passed = assertions.every((r) => r.passed);
    if (passed) passedCases++;
    totalCostUsd += targetTrace.costUsd;

    caseResults.push({
      caseId: evalCase.id,
      caseName: evalCase.name,
      traceId: targetTrace.id,
      passed,
      durationMs: targetTrace.durationMs,
      costUsd: targetTrace.costUsd,
      assertions,
    });
  }

  const totalCases = suite.cases.length;
  const failedCases = totalCases - passedCases;
  const passRatePct = totalCases > 0 ? Math.round((passedCases / totalCases) * 1000) / 10 : 100;

  return {
    id: `run_${randomUUID().slice(0, 12)}`,
    suiteId: suite.id,
    suiteName: suite.name,
    startedAt,
    completedAt: new Date().toISOString(),
    totalCases,
    passedCases,
    failedCases,
    passRatePct,
    totalCostUsd: Math.round(totalCostUsd * 1_000_000) / 1_000_000,
    caseResults,
  };
}

function escapeMarkdownCell(str: string): string {
  return str.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

export function formatEvalMarkdown(run: EvalRunResult): string {
  const lines: string[] = [
    `# Eval Report: ${escapeMarkdownCell(run.suiteName)}`,
    '',
    `- **Run ID:** \`${run.id}\``,
    `- **Pass Rate:** ${run.passedCases}/${run.totalCases} (${run.passRatePct}%)`,
    `- **Total Cost:** $${run.totalCostUsd.toFixed(5)}`,
    '',
    '| Case | Status | Duration | Cost | Details |',
    '| --- | --- | ---: | ---: | --- |',
  ];

  for (const cr of run.caseResults) {
    const badge = cr.passed ? 'PASS' : 'FAIL';
    const failedMsgs = cr.assertions
      .filter((a) => !a.passed)
      .map((a) => a.message)
      .join('; ');
    const details = cr.passed
      ? `${cr.assertions.length} assertions passed`
      : failedMsgs || 'Failed';
    lines.push(
      `| ${escapeMarkdownCell(cr.caseName)} | ${badge} | ${cr.durationMs}ms | $${cr.costUsd.toFixed(5)} | ${escapeMarkdownCell(details)} |`,
    );
  }

  return lines.join('\n');
}
