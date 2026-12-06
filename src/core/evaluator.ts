import { randomUUID } from 'node:crypto';
import { redactText, DEFAULT_REDACTION_CONFIG } from './redactor.js';
import type {
  EvalAssertion,
  EvalAssertionResult,
  EvalCase,
  EvalCaseResult,
  EvalRunResult,
  EvalSuite,
  TraceRecord,
} from './types.js';

export function evaluateAssertion(
  assertion: EvalAssertion,
  trace: TraceRecord,
): EvalAssertionResult {
  const output = trace.outputText || '';
  const caseSensitive = assertion.caseSensitive ?? false;

  switch (assertion.type) {
    case 'contains': {
      const needle = String(assertion.value ?? '');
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
      const needle = String(assertion.value ?? '');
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
      const pattern = String(assertion.value ?? '');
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
      const called = trace.outputToolCalls.map((tc) => tc.name);
      const passed = expected ? called.includes(expected) : called.length > 0;
      return {
        assertion,
        passed,
        message: passed
          ? `Tool "${expected || called[0]}" was called`
          : `Expected tool "${expected}" to be called (got: ${called.join(', ') || 'none'})`,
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
        return {
          assertion,
          passed: true,
          message: `Non-streaming trace (total latency ${trace.durationMs}ms)`,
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
      const scan = redactText(output, DEFAULT_REDACTION_CONFIG);
      const passed = scan.redactionCount === 0;
      return {
        assertion,
        passed,
        message: passed
          ? 'No unredacted PII or secrets detected in output'
          : `Detected ${scan.redactionCount} unredacted secret/PII match(es): ${scan.categories.join(', ')}`,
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
        message: `Judge score ${score}/100 (min ${threshold}) — ${rationale}`,
      };
    }
  }
}

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'must', 'should',
  'have', 'into', 'your', 'about', 'response', 'output', 'answer', 'model',
  'ensure', 'check', 'verify', 'make', 'sure', 'include', 'contains', 'without',
]);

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

  // Extract meaningful rubric keywords
  const keywords = Array.from(
    new Set(
      rubricLower
        .replace(/[^a-z0-9_\s-]/g, ' ')
        .split(/\s+/)
        .filter((w) => w.length >= 4 && !STOP_WORDS.has(w)),
    ),
  );

  if (keywords.length > 0) {
    const matched = keywords.filter((kw) => outLower.includes(kw));
    const ratio = matched.length / keywords.length;
    score += Math.round(ratio * 40);
    notes.push(`${matched.length}/${keywords.length} rubric concepts matched`);
  } else {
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
    const scan = redactText(output, DEFAULT_REDACTION_CONFIG);
    if (scan.redactionCount > 0) {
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
    let targetTrace =
      (evalCase.traceId ? traceById.get(evalCase.traceId) : undefined) ??
      resolveTrace?.(evalCase);

    if (!targetTrace && evalCase.inputPrompt) {
      const needle = evalCase.inputPrompt.toLowerCase();
      targetTrace = traces.find((t) =>
        t.messages.some((m) => m.content.toLowerCase().includes(needle)),
      );
    }

    if (!targetTrace) {
      targetTrace = traces[0];
    }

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
            message: 'No matching trace available to evaluate',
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

export function formatEvalMarkdown(run: EvalRunResult): string {
  const lines: string[] = [
    `# Eval Report: ${run.suiteName}`,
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
      `| ${cr.caseName} | ${badge} | ${cr.durationMs}ms | $${cr.costUsd.toFixed(5)} | ${details} |`,
    );
  }

  return lines.join('\n');
}
