import { describe, expect, test } from 'bun:test';
import { computeLineDiff } from '../src/core/diff.js';
import { evaluateAssertion } from '../src/core/evaluator.js';
import {
  exportTracesToHtml,
  exportTracesToJsonl,
  exportTracesToOtlp,
} from '../src/core/exporter.js';
import { calculateCost, getContextLimit } from '../src/core/pricing.js';
import { DEFAULT_REDACTION_CONFIG, redactJson, redactText } from '../src/core/redactor.js';
import { createDemoSeedData } from '../src/core/seed.js';
import { analyzeContext, estimateTokens } from '../src/core/tokenizer.js';

describe('Pricing & Context Limits', () => {
  test('calculates cost accurately including cached input discount', () => {
    // gpt-4o: input $2.5/1M, cached $1.25/1M, output $10/1M
    const cost = calculateCost('gpt-4o', 1_000_000, 500_000, 500_000);
    // 500k uncached ($1.25) + 500k cached ($0.625) + 500k output ($5.0) = $6.875
    expect(cost).toBe(6.875);
  });

  test('matches versioned model prefixes and assigns $0 to Ollama models', () => {
    expect(calculateCost('claude-3-7-sonnet-20250219', 1_000_000, 0)).toBe(3.0);
    expect(calculateCost('qwen2.5-coder:32b', 100_000, 10_000)).toBe(0);
    expect(getContextLimit('gemini-2.5-flash')).toBe(1_048_576);
  });
});

describe('Tokenizer & Context Window X-Ray', () => {
  test('detects repeated tool loop and tool schema bloat', () => {
    const bigTools = Array.from({ length: 12 }, (_, i) => ({
      name: `search_index_${i}`,
      description: 'Search vector store with structured filters and pagination metadata '.repeat(4),
      parameters: { type: 'object', properties: { q: { type: 'string' } } },
    }));

    const result = analyzeContext({
      systemPrompt: 'Be concise.',
      messages: [
        { role: 'user', content: 'Find bug' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: '1', name: 'read_file', arguments: '{"path":"a.ts"}' }],
        },
        { role: 'tool', content: 'err', toolCallId: '1' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: '2', name: 'read_file', arguments: '{"path": "a.ts"}' }],
        },
      ],
      tools: bigTools,
      model: 'gpt-4o',
      costUsd: 0.15,
      outputText: 'Found it',
    });

    const codes = result.warnings.map((w) => w.code);
    expect(codes).toContain('TOOL_SCHEMA_BLOAT');
    expect(codes).toContain('REPEATED_TOOL_LOOP');
    expect(codes).toContain('HIGH_COST_CALL');
    expect(result.breakdown.totalInputTokens).toBeGreaterThan(estimateTokens('Be concise.'));
  });
});

describe('PII & Secret Redactor', () => {
  test('redacts API keys, emails, JWTs, and Luhn-valid credit cards while ignoring invalid numbers', () => {
    const sample = [
      'openai=sk-proj-1234567890abcdefghij123456',
      'anthropic=sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456',
      'email=alice@example.com',
      'jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
      'valid_cc=4111-1111-1111-1111',
      'fake_num=4111-1111-1111-1112',
    ].join(' ');

    const res = redactText(sample, DEFAULT_REDACTION_CONFIG);
    expect(res.redacted).not.toContain('sk-proj-1234567890');
    expect(res.redacted).not.toContain('sk-ant-api03');
    expect(res.redacted).not.toContain('alice@example.com');
    expect(res.redacted).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(res.redacted).toContain('[REDACTED:CARD_****1111]');
    // Fake Luhn card should NOT be flagged
    expect(res.redacted).toContain('4111-1111-1111-1112');
    expect(res.redactionCount).toBe(5);
  });

  test('redacts authorization headers recursively inside JSON objects', () => {
    const res = redactJson(
      { authorization: 'Bearer super-secret-token-value-1234', nested: { msg: 'ok' } },
      DEFAULT_REDACTION_CONFIG,
    );
    expect(res.redacted.authorization).toBe('[REDACTED:HEADER_SECRET]');
    expect(res.redactionCount).toBe(1);
  });
});

describe('Line Diff, Evaluator & Exporters', () => {
  test('computes LCS line diff accurately', () => {
    const diff = computeLineDiff('line1\nline2\nline3', 'line1\nline2_edited\nline3\nline4');
    expect(diff.unchangedLines).toBe(2);
    expect(diff.removedLines).toBe(1);
    expect(diff.addedLines).toBe(2);
    expect(diff.similarityPct).toBe(50);
  });

  test('evaluates JSON, regex, tool_called, and no_pii_leaked assertions', () => {
    const demo = createDemoSeedData();
    const coderJson = demo.traces.find((t) => t.id === 'tr_coder_04')!;
    const coderTool = demo.traces.find((t) => t.id === 'tr_coder_03')!;

    expect(evaluateAssertion({ type: 'json_valid' }, coderJson).passed).toBe(true);
    expect(
      evaluateAssertion({ type: 'json_has_keys', value: ['status', 'root_cause'] }, coderJson)
        .passed,
    ).toBe(true);
    expect(
      evaluateAssertion({ type: 'tool_called', value: 'apply_patch' }, coderTool).passed,
    ).toBe(true);
    expect(evaluateAssertion({ type: 'no_pii_leaked' }, coderJson).passed).toBe(true);
    expect(evaluateAssertion({ type: 'regex', value: 'fixed' }, coderJson).passed).toBe(true);
  });

  test('exports JSONL, OpenTelemetry OTLP, and HTML reports', () => {
    const traces = createDemoSeedData().traces.slice(0, 3);
    const jsonl = exportTracesToJsonl(traces);
    expect(jsonl.trim().split('\n').length).toBe(3);

    const otlp = JSON.parse(exportTracesToOtlp(traces)) as {
      resourceSpans: Array<{ scopeSpans: Array<{ spans: unknown[] }> }>;
    };
    expect(otlp.resourceSpans[0]!.scopeSpans[0]!.spans.length).toBe(3);

    const html = exportTracesToHtml(traces);
    expect(html).toContain('<!doctype html>');
    expect(html).toContain(traces[0]!.id);
  });
});
