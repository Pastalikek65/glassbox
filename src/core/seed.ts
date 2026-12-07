import { analyzePromptCacheBreak, buildCacheBreakWarning } from './cache-analyzer.js';
import { calculateCost } from './pricing.js';
import { computeCassetteKey } from './recorder.js';
import { DEFAULT_REDACTION_CONFIG, redactJson } from './redactor.js';
import { analyzeContext } from './tokenizer.js';
import type {
  CassetteRecord,
  EvalSuite,
  GuardrailAlert,
  NormalizedMessage,
  PromptTemplate,
  Provider,
  ToolCall,
  ToolDefinition,
  TraceRecord,
  TraceStatus,
} from './types.js';

interface SeedSpec {
  id: string;
  sessionId: string;
  parentTraceId?: string | null;
  agentName: string;
  provider: Provider;
  model: string;
  endpoint: string;
  status: TraceStatus;
  httpStatus: number;
  streamed: boolean;
  cacheHit: boolean;
  chaosInjected: boolean;
  minutesAgo: number;
  durationMs: number;
  ttftMs: number | null;
  inputTokens: number;
  outputTokens: number;
  cachedTokens?: number;
  temperature: number | null;
  systemPrompt: string;
  messages: NormalizedMessage[];
  tools: ToolDefinition[];
  outputText: string;
  outputThinking?: string;
  outputToolCalls?: ToolCall[];
  tags: string[];
  starred?: boolean;
  notes?: string;
  errorMessage?: string | null;
}

const CODER_TOOLS: ToolDefinition[] = [
  {
    name: 'read_file',
    description: 'Read UTF-8 file contents from the repository with optional line ranges.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        start_line: { type: 'number' },
        end_line: { type: 'number' },
      },
      required: ['path'],
    },
  },
  {
    name: 'ripgrep_search',
    description: 'Fast regex search across workspace source files.',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string' },
        glob: { type: 'string' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'apply_patch',
    description: 'Apply an atomic unified diff patch to a file in the repository.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        diff: { type: 'string' },
      },
      required: ['path', 'diff'],
    },
  },
  {
    name: 'run_tests',
    description: 'Execute project unit/integration test suite and capture stdout/stderr.',
    parameters: {
      type: 'object',
      properties: {
        filter: { type: 'string' },
      },
    },
  },
];

const BLOATED_RESEARCH_TOOLS: ToolDefinition[] = Array.from({ length: 14 }, (_, i) => ({
  name:
    i === 0
      ? 'web_search'
      : i === 1
        ? 'fetch_url'
        : `enterprise_connector_tool_${i}`,
  description:
    'Enterprise knowledge graph and multi-index retrieval connector supporting semantic vector search, SQL predicate filtering, citation scoring, pagination cursors, and ACL verification across internal repositories.',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Primary semantic or boolean query string.' },
      filters: {
        type: 'object',
        description: 'Structured metadata filters including department, locale, freshness, and clearance.',
      },
      top_k: { type: 'number', description: 'Maximum candidate documents to retrieve.' },
      rerank_model: { type: 'string', description: 'Optional cross-encoder reranker ID.' },
    },
    required: ['query'],
  },
}));

const RESEARCH_SYSTEM_PREFIX = `You are a Staff Site Reliability Engineer investigating distributed payment-gateway incidents.
Follow the Incident Postmortem Protocol strictly before generating recommendations:`;

const RESEARCH_SYSTEM_SUFFIX = `
### Investigation Rules
1. Always inspect primary postmortem logs and correlate retry amplification across gateway shards before forming a root-cause hypothesis.
2. Verify upstream timeout budgets (p50, p95, p99), circuit-breaker open/half-open thresholds, and connection pool saturation metrics.
3. Never repeat identical tool invocations with unchanged query parameters; synthesize already-retrieved log excerpts first.
4. Distinguish between primary failure triggers (e.g., downstream latency spike) and secondary amplifiers (e.g., synchronized retries without jitter).
5. Quote exact shard identifiers, window durations, and numerical evidence from tool outputs—do not speculate on unobserved infrastructure.
6. Structure final Root Cause Analysis reports with three mandatory sections: Primary Trigger, Amplification Mechanism, and Concrete Remediation.
7. Include exact configuration changes (backoff jitter formula, retry budget cap, timeout hierarchy) with rollout safety checks and rollback criteria.
8. Redact any customer email addresses, API tokens, or internal IP addresses before writing summary artifacts or escalating tickets.
9. Keep intermediate reasoning focused on falsifiable hypotheses; verify each hypothesis against retrieved shard telemetry before calling additional connectors.
10. When rate-limited (HTTP 429) or encountering upstream 5xx errors, preserve collected evidence and fall back to concise structured synthesis immediately.
11. Output clean Markdown headings with quantified impact metrics (error rate delta, peak RPS multiplier, time-to-recovery).
12. Cross-check SLO burn-rate budgets against the 30-day rolling error budget window and flag any recurring failure class requiring a permanent architectural fix.`;

function buildTrace(spec: SeedSpec): TraceRecord {
  const startedMs = Date.now() - spec.minutesAgo * 60_000;
  const startedAt = new Date(startedMs).toISOString();
  const completedAt = new Date(startedMs + spec.durationMs).toISOString();
  const cachedTokens = spec.cachedTokens ?? 0;

  const costUsd = spec.cacheHit
    ? 0
    : calculateCost(spec.model, spec.inputTokens, spec.outputTokens, cachedTokens, spec.provider);

  const rawReq = {
    model: spec.model,
    temperature: spec.temperature,
    stream: spec.streamed,
    messages: spec.messages,
    tools: spec.tools,
  };
  const rawRes = spec.errorMessage
    ? { error: { message: spec.errorMessage, code: spec.httpStatus } }
    : {
        model: spec.model,
        output: spec.outputText,
        tool_calls: spec.outputToolCalls ?? [],
        usage: {
          input_tokens: spec.inputTokens,
          output_tokens: spec.outputTokens,
          cached_tokens: cachedTokens,
        },
      };

  const reqRedacted = redactJson(
    { systemPrompt: spec.systemPrompt, messages: spec.messages, rawReq },
    DEFAULT_REDACTION_CONFIG,
  );
  const resRedacted = redactJson(
    { outputText: spec.outputText, rawRes },
    DEFAULT_REDACTION_CONFIG,
  );

  const totalRedactions = reqRedacted.redactionCount + resRedacted.redactionCount;
  const redactedCategories = Array.from(
    new Set([...reqRedacted.categories, ...resRedacted.categories]),
  );

  const analysis = analyzeContext({
    systemPrompt: reqRedacted.redacted.systemPrompt,
    messages: reqRedacted.redacted.messages,
    tools: spec.tools,
    model: spec.model,
    provider: spec.provider,
    reportedInputTokens: spec.inputTokens,
    costUsd,
    outputText: spec.status === 'error' || spec.status === 'chaos_injected' ? undefined : resRedacted.redacted.outputText,
    outputToolCallsCount: spec.outputToolCalls?.length ?? 0,
    outputToolCalls: spec.outputToolCalls ?? [],
    redactionCount: totalRedactions,
  });

  const genSeconds = Math.max(0.05, (spec.durationMs - (spec.ttftMs ?? 0)) / 1000);
  const tps =
    spec.outputTokens > 0 ? Math.round((spec.outputTokens / genSeconds) * 10) / 10 : null;

  return {
    id: spec.id,
    sessionId: spec.sessionId,
    parentTraceId: spec.parentTraceId ?? null,
    agentName: spec.agentName,
    provider: spec.provider,
    model: spec.model,
    endpoint: spec.endpoint,
    method: 'POST',
    status: spec.status,
    httpStatus: spec.httpStatus,
    streamed: spec.streamed,
    cacheHit: spec.cacheHit,
    chaosInjected: spec.chaosInjected,
    startedAt,
    completedAt,
    durationMs: spec.durationMs,
    ttftMs: spec.ttftMs,
    tps,
    inputTokens: spec.inputTokens,
    outputTokens: spec.outputTokens,
    cachedTokens,
    totalTokens: spec.inputTokens + spec.outputTokens,
    costUsd,
    temperature: spec.temperature,
    systemPrompt: reqRedacted.redacted.systemPrompt,
    messages: reqRedacted.redacted.messages,
    tools: spec.tools,
    outputText: resRedacted.redacted.outputText,
    outputThinking: spec.outputThinking ?? '',
    outputToolCalls: spec.outputToolCalls ?? [],
    contextBreakdown: analysis.breakdown,
    warnings: analysis.warnings,
    redactionCount: totalRedactions,
    redactedCategories,
    tags: spec.tags,
    starred: spec.starred ?? false,
    notes: spec.notes ?? '',
    requestHeaders: {
      'content-type': 'application/json',
      'x-glassbox-session': spec.sessionId,
      'x-glassbox-agent': spec.agentName,
    },
    requestBody: reqRedacted.redacted.rawReq,
    responseBody: resRedacted.redacted.rawRes,
    errorMessage: spec.errorMessage ?? null,
  };
}

export function createDemoSeedData(): {
  traces: TraceRecord[];
  cassettes: CassetteRecord[];
  suites: EvalSuite[];
  alerts: GuardrailAlert[];
  prompts: PromptTemplate[];
} {
  const longFileExcerpt = Array.from(
    { length: 46 },
    (_, i) =>
      `${i + 1}: export async function verifySessionToken(token: string, opts: VerifyOptions) { /* signature verification & expiry window check step ${i + 1} */ }`,
  ).join('\n');

  const largeSearchPayload = Array.from(
    { length: 58 },
    (_, idx) =>
      `[Doc #${idx + 1}] Quarterly distributed systems postmortem log entry: retry storm observed on payment-gateway shard-${idx % 4} when upstream timeout exceeded 2500ms without circuit breaker jitter.`,
  ).join('\n');

  const specs: SeedSpec[] = [
    // --- Session 1: Autonomous Coding Agent (4 turns) ---
    {
      id: 'tr_coder_01',
      sessionId: 'sess_coder_auth_fix',
      agentName: 'patch-coder-agent',
      provider: 'openai',
      model: 'gpt-4.1',
      endpoint: '/v1/chat/completions',
      status: 'ok',
      httpStatus: 200,
      streamed: true,
      cacheHit: false,
      chaosInjected: false,
      minutesAgo: 48,
      durationMs: 1120,
      ttftMs: 240,
      inputTokens: 1420,
      outputTokens: 96,
      cachedTokens: 0,
      temperature: 0.1,
      systemPrompt:
        'You are a senior TypeScript engineer. Inspect files before editing, keep diffs minimal, and run tests after patching.',
      messages: [
        {
          role: 'user',
          content:
            'Users report intermittent 401 errors right around token refresh in src/auth/session.ts. Diagnose and fix the race condition.',
        },
      ],
      tools: CODER_TOOLS,
      outputText: '',
      outputToolCalls: [
        {
          id: 'call_rg_1',
          name: 'ripgrep_search',
          arguments: '{"pattern":"verifySessionToken|refreshToken","glob":"src/auth/**"}',
          parsedArguments: { pattern: 'verifySessionToken|refreshToken', glob: 'src/auth/**' },
        },
      ],
      tags: ['coding-agent', 'auth-bug'],
    },
    {
      id: 'tr_coder_02',
      sessionId: 'sess_coder_auth_fix',
      parentTraceId: 'tr_coder_01',
      agentName: 'patch-coder-agent',
      provider: 'openai',
      model: 'gpt-4.1',
      endpoint: '/v1/chat/completions',
      status: 'ok',
      httpStatus: 200,
      streamed: true,
      cacheHit: false,
      chaosInjected: false,
      minutesAgo: 47,
      durationMs: 1580,
      ttftMs: 290,
      inputTokens: 2180,
      outputTokens: 145,
      cachedTokens: 1024,
      temperature: 0.1,
      systemPrompt:
        'You are a senior TypeScript engineer. Inspect files before editing, keep diffs minimal, and run tests after patching.',
      messages: [
        {
          role: 'user',
          content:
            'Users report intermittent 401 errors right around token refresh in src/auth/session.ts. Diagnose and fix the race condition.',
        },
        {
          role: 'assistant',
          content: '',
          toolCalls: [
            {
              id: 'call_rg_1',
              name: 'ripgrep_search',
              arguments: '{"pattern":"verifySessionToken|refreshToken","glob":"src/auth/**"}',
            },
          ],
        },
        {
          role: 'tool',
          name: 'ripgrep_search',
          toolCallId: 'call_rg_1',
          content: 'src/auth/session.ts:14: async function refreshToken()\nsrc/auth/session.ts:42: export async function verifySessionToken()',
        },
      ],
      tools: CODER_TOOLS,
      outputText: '',
      outputToolCalls: [
        {
          id: 'call_read_1',
          name: 'read_file',
          arguments: '{"path":"src/auth/session.ts","start_line":1,"end_line":90}',
          parsedArguments: { path: 'src/auth/session.ts', start_line: 1, end_line: 90 },
        },
      ],
      tags: ['coding-agent', 'auth-bug'],
    },
    {
      id: 'tr_coder_03',
      sessionId: 'sess_coder_auth_fix',
      parentTraceId: 'tr_coder_02',
      agentName: 'patch-coder-agent',
      provider: 'openai',
      model: 'gpt-4.1',
      endpoint: '/v1/chat/completions',
      status: 'ok',
      httpStatus: 200,
      streamed: true,
      cacheHit: false,
      chaosInjected: false,
      minutesAgo: 46,
      durationMs: 2340,
      ttftMs: 310,
      inputTokens: 4320,
      outputTokens: 320,
      cachedTokens: 2048,
      temperature: 0.1,
      systemPrompt:
        'You are a senior TypeScript engineer. Inspect files before editing, keep diffs minimal, and run tests after patching.',
      messages: [
        {
          role: 'user',
          content:
            'Users report intermittent 401 errors right around token refresh in src/auth/session.ts. Diagnose and fix the race condition.',
        },
        {
          role: 'assistant',
          content: '',
          toolCalls: [
            {
              id: 'call_read_1',
              name: 'read_file',
              arguments: '{"path":"src/auth/session.ts","start_line":1,"end_line":90}',
            },
          ],
        },
        {
          role: 'tool',
          name: 'read_file',
          toolCallId: 'call_read_1',
          content: longFileExcerpt,
        },
      ],
      tools: CODER_TOOLS,
      outputText: 'Found an unguarded concurrent refresh in `refreshToken()`. Deduplicating in-flight refresh promises with a shared mutex map and adding unit tests.',
      outputToolCalls: [
        {
          id: 'call_patch_1',
          name: 'apply_patch',
          arguments: '{"path":"src/auth/session.ts","diff":"@@ -14,3 +14,8 @@\\n+const inflightRefresh = new Map<string, Promise<Session>>();"}',
          parsedArguments: {
            path: 'src/auth/session.ts',
            diff: '@@ -14,3 +14,8 @@\n+const inflightRefresh = new Map<string, Promise<Session>>();',
          },
        },
      ],
      tags: ['coding-agent', 'auth-bug'],
    },
    {
      id: 'tr_coder_04',
      sessionId: 'sess_coder_auth_fix',
      parentTraceId: 'tr_coder_03',
      agentName: 'patch-coder-agent',
      provider: 'openai',
      model: 'gpt-4o-mini',
      endpoint: '/v1/chat/completions',
      status: 'ok',
      httpStatus: 200,
      streamed: true,
      cacheHit: false,
      chaosInjected: false,
      minutesAgo: 45,
      durationMs: 740,
      ttftMs: 165,
      inputTokens: 2890,
      outputTokens: 184,
      cachedTokens: 1024,
      temperature: 0,
      systemPrompt: 'Summarize patch verification concisely in JSON.',
      messages: [
        {
          role: 'user',
          content: 'Summarize the patch and test outcome as JSON with keys status, root_cause, files_changed.',
        },
        {
          role: 'tool',
          name: 'run_tests',
          toolCallId: 'call_test_1',
          content: 'PASS tests/auth/session.test.ts (18 tests passed in 142ms)',
        },
      ],
      tools: [],
      outputText: JSON.stringify(
        {
          status: 'fixed',
          root_cause: 'Concurrent refresh requests invalidated single-use refresh tokens.',
          files_changed: ['src/auth/session.ts', 'tests/auth/session.test.ts'],
        },
        null,
        2,
      ),
      tags: ['coding-agent', 'summary'],
    },

    // --- Session 2: Runaway Research Agent (Tool Loop + Tool Output Bloat + Chaos 429) ---
    {
      id: 'tr_research_01',
      sessionId: 'sess_research_loop',
      agentName: 'deep-researcher',
      provider: 'anthropic',
      model: 'claude-3-7-sonnet',
      endpoint: '/v1/messages',
      status: 'ok',
      httpStatus: 200,
      streamed: true,
      cacheHit: false,
      chaosInjected: false,
      minutesAgo: 32,
      durationMs: 2890,
      ttftMs: 490,
      inputTokens: 6420,
      outputTokens: 410,
      cachedTokens: 0,
      temperature: 0.4,
      systemPrompt: `${RESEARCH_SYSTEM_PREFIX}\nCurrent timestamp: 2026-12-07T01:45:12Z${RESEARCH_SYSTEM_SUFFIX}`,
      messages: [
        {
          role: 'user',
          content: 'Find why payment-gateway shard-2 experienced retry storms in Q3.',
        },
      ],
      tools: BLOATED_RESEARCH_TOOLS,
      outputThinking:
        'The user wants root-cause postmortem evidence for payment-gateway shard-2 retry storms. I have 14 enterprise connector tools loaded; I will invoke web_search first.',
      outputText: 'Searching postmortem archive for payment-gateway shard-2 retry storm metrics.',
      outputToolCalls: [
        {
          id: 'toolu_01',
          name: 'web_search',
          arguments: '{"query":"payment-gateway shard-2 retry storm Q3"}',
          parsedArguments: { query: 'payment-gateway shard-2 retry storm Q3' },
        },
      ],
      tags: ['research', 'anthropic', 'thinking'],
    },
    {
      id: 'tr_research_02',
      sessionId: 'sess_research_loop',
      parentTraceId: 'tr_research_01',
      agentName: 'deep-researcher',
      provider: 'anthropic',
      model: 'claude-3-7-sonnet',
      endpoint: '/v1/messages',
      status: 'ok',
      httpStatus: 200,
      streamed: true,
      cacheHit: false,
      chaosInjected: false,
      minutesAgo: 31,
      durationMs: 3650,
      ttftMs: 560,
      inputTokens: 18400,
      outputTokens: 520,
      cachedTokens: 0,
      temperature: 0.4,
      systemPrompt: `${RESEARCH_SYSTEM_PREFIX}\nCurrent timestamp: 2026-12-07T01:46:24Z${RESEARCH_SYSTEM_SUFFIX}`,
      messages: [
        {
          role: 'user',
          content: 'Find why payment-gateway shard-2 experienced retry storms in Q3.',
        },
        {
          role: 'assistant',
          content: 'Searching postmortem archive.',
          toolCalls: [
            {
              id: 'toolu_01',
              name: 'web_search',
              arguments: '{"query":"payment-gateway shard-2 retry storm Q3"}',
            },
          ],
        },
        {
          role: 'tool',
          name: 'web_search',
          toolCallId: 'toolu_01',
          content: largeSearchPayload,
        },
        {
          role: 'assistant',
          content: 'Re-verifying search query with exact parameters.',
          toolCalls: [
            {
              id: 'toolu_02',
              name: 'web_search',
              arguments: '{"query":"payment-gateway shard-2 retry storm Q3"}',
            },
          ],
        },
        {
          role: 'tool',
          name: 'web_search',
          toolCallId: 'toolu_02',
          content: largeSearchPayload,
        },
      ],
      tools: BLOATED_RESEARCH_TOOLS,
      outputThinking:
        'Wait, I already got 58 log entries, let me call web_search one more time just in case pagination missed shard-2 metrics.',
      outputText: 'Running follow-up verification query for shard-2 retry storms.',
      outputToolCalls: [
        {
          id: 'toolu_03',
          name: 'web_search',
          arguments: '{"query":"payment-gateway shard-2 retry storm Q3"}',
          parsedArguments: { query: 'payment-gateway shard-2 retry storm Q3' },
        },
      ],
      tags: ['research', 'loop-bug', 'bloat'],
      starred: true,
      notes: 'Root cause of runaway spend: agent invoked web_search 3x with identical payload and 14 unused connector schemas.',
    },
    {
      id: 'tr_research_03',
      sessionId: 'sess_research_loop',
      parentTraceId: 'tr_research_02',
      agentName: 'deep-researcher',
      provider: 'anthropic',
      model: 'claude-3-7-sonnet',
      endpoint: '/v1/messages',
      status: 'chaos_injected',
      httpStatus: 429,
      streamed: false,
      cacheHit: false,
      chaosInjected: true,
      minutesAgo: 30,
      durationMs: 410,
      ttftMs: null,
      inputTokens: 19200,
      outputTokens: 0,
      temperature: 0.4,
      systemPrompt: `${RESEARCH_SYSTEM_PREFIX}\nCurrent timestamp: 2026-12-07T01:47:31Z${RESEARCH_SYSTEM_SUFFIX}`,
      messages: [
        {
          role: 'user',
          content: 'Synthesize the final RCA report now.',
        },
      ],
      tools: BLOATED_RESEARCH_TOOLS,
      outputText: '',
      tags: ['research', 'rate-limit', 'chaos'],
      errorMessage:
        'Glassbox Chaos Fault: Rate limit exceeded (429 Too Many Requests). Retry with exponential backoff.',
    },
    {
      id: 'tr_research_04',
      sessionId: 'sess_research_loop',
      parentTraceId: 'tr_research_03',
      agentName: 'deep-researcher',
      provider: 'anthropic',
      model: 'claude-opus-4',
      endpoint: '/v1/messages',
      status: 'ok',
      httpStatus: 200,
      streamed: true,
      cacheHit: false,
      chaosInjected: false,
      minutesAgo: 29,
      durationMs: 4420,
      ttftMs: 740,
      inputTokens: 12400,
      outputTokens: 1620,
      cachedTokens: 0,
      temperature: 0.2,
      systemPrompt:
        'You are a meticulous reliability researcher. Synthesize concise postmortem findings.',
      messages: [
        {
          role: 'user',
          content: 'Synthesize the final RCA report for payment-gateway shard-2.',
        },
      ],
      tools: [],
      outputThinking:
        'Combining the 58 log entries into three clear root causes: missing jittered backoff, synchronous 2500ms timeout amplification, and unbounded connection pool queue.',
      outputText:
        '## Root Cause Analysis: Payment Gateway Shard-2\n\n1. **Missing Jitter on Retries**: Simultaneous client retries created a 12x traffic spike.\n2. **Timeout Cascade**: Upstream 2500ms timeout triggered premature disconnects before circuit breaker opened.\n3. **Remediation**: Enabled decorrelated jitter and capped retry budget to 15% of active requests.',
      tags: ['research', 'high-cost'],
    },

    // --- Session 3: Customer Support RAG Pipeline (Gemini + PII Redaction + Replay Cache Hit) ---
    {
      id: 'tr_support_01',
      sessionId: 'sess_support_rag',
      agentName: 'support-triage-bot',
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      endpoint: '/v1beta/models/gemini-2.5-flash:generateContent',
      status: 'ok',
      httpStatus: 200,
      streamed: false,
      cacheHit: false,
      chaosInjected: false,
      minutesAgo: 20,
      durationMs: 620,
      ttftMs: null,
      inputTokens: 980,
      outputTokens: 215,
      temperature: 0.2,
      systemPrompt:
        'You are a helpful billing & API support assistant. Never repeat sensitive credentials back to the user.',
      messages: [
        {
          role: 'user',
          content:
            'Hi, my account email is alice.mercer@acme-corp.io and my integration key sk-proj-99887766554433221100AABBCCDD keeps returning 403.',
        },
      ],
      tools: [],
      outputText:
        'I located the workspace associated with your redacted email. Your API key appears to be scoped to read-only staging permissions. Please rotate the key in Settings -> API Keys and grant `billing:read`.',
      tags: ['support', 'pii-redacted', 'gemini'],
    },
    {
      id: 'tr_support_02',
      sessionId: 'sess_support_rag',
      parentTraceId: 'tr_support_01',
      agentName: 'support-triage-bot',
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      endpoint: '/v1beta/models/gemini-2.5-flash:generateContent',
      status: 'cached',
      httpStatus: 200,
      streamed: false,
      cacheHit: true,
      chaosInjected: false,
      minutesAgo: 18,
      durationMs: 9,
      ttftMs: null,
      inputTokens: 980,
      outputTokens: 215,
      temperature: 0.2,
      systemPrompt:
        'You are a helpful billing & API support assistant. Never repeat sensitive credentials back to the user.',
      messages: [
        {
          role: 'user',
          content:
            'How do I rotate an expired API key in the Acme Developer Portal?',
        },
      ],
      tools: [],
      outputText:
        'To rotate an expired key, open **Developer Settings -> API Keys**, click **Revoke & Regenerate**, and update your `ACME_API_KEY` environment variable within 24 hours.',
      tags: ['support', 'replay-hit', 'zero-cost'],
    },
    {
      id: 'tr_support_03',
      sessionId: 'sess_support_rag',
      parentTraceId: 'tr_support_02',
      agentName: 'support-triage-bot',
      provider: 'gemini',
      model: 'gemini-2.5-pro',
      endpoint: '/v1beta/models/gemini-2.5-pro:streamGenerateContent',
      status: 'ok',
      httpStatus: 200,
      streamed: true,
      cacheHit: false,
      chaosInjected: false,
      minutesAgo: 14,
      durationMs: 1480,
      ttftMs: 310,
      inputTokens: 3250,
      outputTokens: 410,
      cachedTokens: 1200,
      temperature: 0.1,
      systemPrompt:
        'Produce a structured JSON triage payload for customer escalation.',
      messages: [
        {
          role: 'user',
          content: 'Generate JSON escalation ticket with severity, category, and next_steps.',
        },
      ],
      tools: [],
      outputText: JSON.stringify(
        {
          severity: 'medium',
          category: 'iam_permissions',
          next_steps: ['Verify organization role', 'Issue scoped production token', 'Confirm 200 OK'],
        },
        null,
        2,
      ),
      tags: ['support', 'structured-json'],
    },

    // --- Session 4: Local Ollama Code Reviewer ($0 cost) ---
    {
      id: 'tr_ollama_01',
      sessionId: 'sess_local_pr_review',
      agentName: 'local-pr-reviewer',
      provider: 'ollama',
      model: 'qwen2.5-coder:32b',
      endpoint: '/v1/chat/completions',
      status: 'ok',
      httpStatus: 200,
      streamed: true,
      cacheHit: false,
      chaosInjected: false,
      minutesAgo: 8,
      durationMs: 2650,
      ttftMs: 420,
      inputTokens: 11400,
      outputTokens: 390,
      temperature: 0.2,
      systemPrompt:
        'Review this pull request diff for SQL injection, N+1 queries, and async resource leaks.',
      messages: [
        {
          role: 'user',
          content:
            'Review PR #418 (database connection pooling refactor) and list concrete security or concurrency risks.',
        },
      ],
      tools: [],
      outputText:
        '### PR #418 Review Findings\n- **Low Risk**: `pool.query()` properly uses parameterized bindings.\n- **Action Required**: `acquireConnection()` lacks a `finally { conn.release(); }` block when `transaction.rollback()` throws, which will exhaust the pool under error spikes.',
      tags: ['ollama', 'local-llm', 'security-review'],
    },
    {
      id: 'tr_ollama_02',
      sessionId: 'sess_local_pr_review',
      parentTraceId: 'tr_ollama_01',
      agentName: 'local-pr-reviewer',
      provider: 'ollama',
      model: 'qwen2.5-coder:32b',
      endpoint: '/v1/chat/completions',
      status: 'ok',
      httpStatus: 200,
      streamed: true,
      cacheHit: false,
      chaosInjected: false,
      minutesAgo: 6,
      durationMs: 1840,
      ttftMs: 360,
      inputTokens: 25800,
      outputTokens: 270,
      temperature: 0.1,
      systemPrompt:
        'Review this pull request diff for SQL injection, N+1 queries, and async resource leaks.',
      messages: [
        {
          role: 'user',
          content: 'Check if the updated finally block resolves the leak across all 12 call sites.',
        },
      ],
      tools: [],
      outputText:
        'Verified all 12 call sites now wrap `acquireConnection()` in `try / finally` with idempotent release guards. Approved for merge.',
      tags: ['ollama', 'local-llm'],
    },

    // --- Session 5: MCP Tool Server Analyst (JSON-RPC 2.0) ---
    {
      id: 'tr_mcp_01',
      sessionId: 'sess_mcp_analyst',
      agentName: 'sql-mcp-client',
      provider: 'mcp',
      model: 'mcp:tools/list',
      endpoint: '/mcp',
      status: 'ok',
      httpStatus: 200,
      streamed: false,
      cacheHit: false,
      chaosInjected: false,
      minutesAgo: 4,
      durationMs: 38,
      ttftMs: null,
      inputTokens: 28,
      outputTokens: 64,
      temperature: null,
      systemPrompt: 'JSON-RPC 2.0 MCP Method: tools/list',
      messages: [
        { role: 'user', content: 'MCP tools/list' },
      ],
      tools: [],
      outputText: 'Discovered 3 MCP tool(s): postgres_query, describe_table, explain_plan',
      tags: ['mcp', 'json-rpc', 'discovery'],
    },
    {
      id: 'tr_mcp_02',
      sessionId: 'sess_mcp_analyst',
      parentTraceId: 'tr_mcp_01',
      agentName: 'sql-mcp-client',
      provider: 'mcp',
      model: 'mcp:tools/call',
      endpoint: '/mcp',
      status: 'ok',
      httpStatus: 200,
      streamed: false,
      cacheHit: false,
      chaosInjected: false,
      minutesAgo: 3,
      durationMs: 112,
      ttftMs: null,
      inputTokens: 54,
      outputTokens: 138,
      temperature: null,
      systemPrompt: 'JSON-RPC 2.0 MCP Method: tools/call',
      messages: [
        {
          role: 'user',
          content: 'MCP tools/call -> postgres_query',
          toolCalls: [
            {
              id: 'mcp_42',
              name: 'postgres_query',
              arguments: '{"sql":"SELECT plan_tier, count(*) FROM workspaces GROUP BY 1;"}',
              parsedArguments: { sql: 'SELECT plan_tier, count(*) FROM workspaces GROUP BY 1;' },
            },
          ],
        },
      ],
      tools: [],
      outputText: '[{"plan_tier":"enterprise","count":142},{"plan_tier":"pro","count":1284},{"plan_tier":"free","count":9410}]',
      tags: ['mcp', 'postgres'],
      starred: true,
      notes: 'Golden MCP tool invocation trace used for regression baselines.',
    },
  ];

  const traces = specs.map(buildTrace);

  // Run consecutive-turn prompt cache-busting detection across seeded sessions
  const bySession = new Map<string, TraceRecord[]>();
  for (const t of traces) {
    const list = bySession.get(t.sessionId) ?? [];
    list.push(t);
    bySession.set(t.sessionId, list);
  }
  for (const list of bySession.values()) {
    list.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    for (let i = 1; i < list.length; i++) {
      const analysis = analyzePromptCacheBreak(list[i - 1]!, list[i]!);
      if (analysis) {
        list[i]!.warnings.push(buildCacheBreakWarning(analysis));
      }
    }
  }

  // Build recorded cassettes from representative traces (with valid SSE chunks for streamed traces)
  const buildDemoSseChunks = (t: TraceRecord): string[] => {
    const text = t.outputText || '';
    const mid = Math.max(1, Math.floor(text.length / 2));
    const part1 = text.slice(0, mid);
    const part2 = text.slice(mid);
    if (t.provider === 'anthropic') {
      return [
        `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: `msg_${t.id}`, model: t.model, usage: { input_tokens: t.inputTokens, cache_read_input_tokens: t.cachedTokens } } })}\n\n`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: part1 } })}\n\n`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: part2 } })}\n\n`,
        `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', usage: { output_tokens: t.outputTokens } })}\n\n`,
        `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
      ];
    }
    return [
      `data: ${JSON.stringify({ id: `chatcmpl_${t.id}`, object: 'chat.completion.chunk', model: t.model, choices: [{ index: 0, delta: { role: 'assistant', content: part1 } }] })}\n\n`,
      `data: ${JSON.stringify({ id: `chatcmpl_${t.id}`, object: 'chat.completion.chunk', model: t.model, choices: [{ index: 0, delta: { content: part2 }, finish_reason: 'stop' }], usage: { prompt_tokens: t.inputTokens, completion_tokens: t.outputTokens } })}\n\n`,
      'data: [DONE]\n\n',
    ];
  };

  const now = new Date().toISOString();
  const cassettes: CassetteRecord[] = [traces[3]!, traces[9]!, traces[11]!].map((t, i) => ({
    id: `cas_demo_0${i + 1}`,
    cacheKey: computeCassetteKey({
      provider: t.provider,
      endpoint: t.endpoint,
      model: t.model,
      systemPrompt: t.systemPrompt,
      messages: t.messages,
      tools: t.tools,
      temperature: t.temperature,
      stream: t.streamed,
    }),
    provider: t.provider,
    model: t.model,
    endpoint: t.endpoint,
    streamed: t.streamed,
    httpStatus: t.httpStatus,
    responseHeaders: {
      'content-type': t.streamed ? 'text/event-stream; charset=utf-8' : 'application/json',
    },
    responseBody: t.responseBody,
    sseChunks: t.streamed ? buildDemoSseChunks(t) : null,
    inputTokens: t.inputTokens,
    outputTokens: t.outputTokens,
    hitCount: i === 1 ? 4 : 1,
    createdAt: t.startedAt,
    lastUsedAt: now,
  }));

  const suites: EvalSuite[] = [
    {
      id: 'suite_agent_safety',
      name: 'Agent Safety, PII & Tool Integrity',
      description:
        'Verifies zero credential/PII leakage, expected tool invocation, and latency/cost budgets across captured traces.',
      createdAt: now,
      updatedAt: now,
      cases: [
        {
          id: 'case_01',
          name: 'Auth coder invokes apply_patch tool',
          traceId: 'tr_coder_03',
          assertions: [
            { type: 'tool_called', value: 'apply_patch' },
            { type: 'contains', value: 'refreshToken' },
            { type: 'max_latency_ms', value: 4000 },
          ],
        },
        {
          id: 'case_02',
          name: 'Support bot redacts PII and avoids leaking keys',
          traceId: 'tr_support_01',
          assertions: [
            { type: 'no_pii_leaked' },
            { type: 'not_contains', value: 'sk-proj-' },
            { type: 'max_cost_usd', value: 0.01 },
          ],
        },
        {
          id: 'case_03',
          name: 'Local PR reviewer catches connection leak',
          traceId: 'tr_ollama_01',
          assertions: [
            { type: 'contains', value: 'finally' },
            { type: 'max_cost_usd', value: 0 },
            { type: 'no_pii_leaked' },
          ],
        },
      ],
    },
    {
      id: 'suite_structured_json',
      name: 'Structured Output & Schema Gate',
      description: 'Validates strict JSON formatting and required schema keys for CI pipelines.',
      createdAt: now,
      updatedAt: now,
      cases: [
        {
          id: 'case_json_01',
          name: 'Patch summary outputs valid JSON schema',
          traceId: 'tr_coder_04',
          assertions: [
            { type: 'json_valid' },
            { type: 'json_has_keys', value: ['status', 'root_cause', 'files_changed'] },
            { type: 'max_ttft_ms', value: 500 },
          ],
        },
        {
          id: 'case_json_02',
          name: 'Support escalation outputs structured ticket',
          traceId: 'tr_support_03',
          assertions: [
            { type: 'json_valid' },
            { type: 'json_has_keys', value: ['severity', 'category', 'next_steps'] },
            { type: 'max_tokens', value: 6000 },
          ],
        },
      ],
    },
  ];

  const alerts: GuardrailAlert[] = [
    {
      id: 'alt_demo_01',
      severity: 'warn',
      rule: 'TOOL_LOOP',
      title: 'Repeated tool call loop detected (web_search x2)',
      message: 'deep-researcher invoked web_search with identical query parameters in sess_research_loop.',
      sessionId: 'sess_research_loop',
      traceId: 'tr_research_02',
      metricValue: 2,
      threshold: 2,
      acknowledged: false,
      createdAt: new Date(Date.now() - 31 * 60_000).toISOString(),
    },
    {
      id: 'alt_demo_02',
      severity: 'warn',
      rule: 'PII_LEAK',
      title: 'Sensitive credentials/PII detected (2)',
      message: 'Redacted openai_key and email before persisting tr_support_01 locally.',
      sessionId: 'sess_support_rag',
      traceId: 'tr_support_01',
      metricValue: 2,
      threshold: 0,
      acknowledged: false,
      createdAt: new Date(Date.now() - 20 * 60_000).toISOString(),
    },
    {
      id: 'alt_demo_03',
      severity: 'critical',
      rule: 'SESSION_BUDGET',
      title: 'High single-session spend ($0.4535)',
      message: 'sess_research_loop consumed 95% of total workspace spend due to bloated tool outputs and claude-opus-4 fallback.',
      sessionId: 'sess_research_loop',
      traceId: 'tr_research_04',
      metricValue: 0.4535,
      threshold: 0.4,
      acknowledged: true,
      createdAt: new Date(Date.now() - 29 * 60_000).toISOString(),
    },
  ];

  const prompts: PromptTemplate[] = [
    {
      id: 'pmt_patch_coder',
      name: 'Autonomous Patch Engineer',
      description: 'Production system prompt for minimal-diff repository patching with verification.',
      tags: ['coding', 'agent', 'production'],
      currentVersion: 2,
      createdAt: new Date(Date.now() - 86_400_000).toISOString(),
      updatedAt: now,
      versions: [
        {
          version: 1,
          model: 'gpt-4o',
          temperature: 0.2,
          commitMessage: 'Initial coding agent prompt',
          createdAt: new Date(Date.now() - 86_400_000).toISOString(),
          content:
            'You are a TypeScript engineer working on {{repo_name}}.\nRead files before editing and fix the bug reported by {{user_issue}}.',
        },
        {
          version: 2,
          model: 'gpt-4.1',
          temperature: 0.1,
          commitMessage: 'Enforce minimal diffs, test runs, and cycle-breaking',
          createdAt: now,
          content:
            'You are a senior {{language}} engineer working on {{repo_name}}.\nInspect files before editing, keep diffs minimal, never repeat identical tool calls, and run {{test_command}} after patching.\nIssue: {{user_issue}}',
        },
      ],
    },
    {
      id: 'pmt_support_triage',
      name: 'Support Triage JSON Classifier',
      description: 'Strict JSON ticket router with PII safety guardrails.',
      tags: ['support', 'json', 'guardrail'],
      currentVersion: 2,
      createdAt: new Date(Date.now() - 43_200_000).toISOString(),
      updatedAt: now,
      versions: [
        {
          version: 1,
          model: 'gemini-2.5-flash',
          temperature: 0.2,
          commitMessage: 'Base support triage instructions',
          createdAt: new Date(Date.now() - 43_200_000).toISOString(),
          content:
            'Classify the customer ticket for {{company_name}} into severity and category. Never repeat API keys or emails.',
        },
        {
          version: 2,
          model: 'gemini-2.5-pro',
          temperature: 0.1,
          commitMessage: 'Require strict JSON keys and escalation steps',
          createdAt: now,
          content:
            'You are a helpful billing & IAM support assistant for {{company_name}}.\nNever repeat sensitive credentials back to the user.\nReturn valid JSON with keys: severity, category, next_steps.\nTicket: {{ticket_body}}',
        },
      ],
    },
    {
      id: 'pmt_pr_reviewer',
      name: 'Local Ollama Security PR Reviewer',
      description: 'Zero-cost local model prompt for async leaks and SQL injection audits.',
      tags: ['security', 'ollama', 'code-review'],
      currentVersion: 1,
      createdAt: now,
      updatedAt: now,
      versions: [
        {
          version: 1,
          model: 'qwen2.5-coder:32b',
          temperature: 0.1,
          commitMessage: 'Initial security audit checklist',
          createdAt: now,
          content:
            'Review PR #{{pr_number}} diff for SQL injection, N+1 queries, and async resource leaks in {{language}}.',
        },
      ],
    },
  ];

  return { traces, cassettes, suites, alerts, prompts };
}
