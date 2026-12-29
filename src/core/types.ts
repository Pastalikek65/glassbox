export type Provider =
  | 'openai'
  | 'anthropic'
  | 'gemini'
  | 'ollama'
  | 'mcp'
  | 'azure'
  | 'bedrock'
  | 'custom';

export type ProxyMode = 'passthrough' | 'record' | 'replay' | 'chaos';

export type TraceStatus = 'ok' | 'error' | 'cached' | 'chaos_injected' | 'streaming';

export type DiagnosticSeverity = 'info' | 'warn' | 'critical';

export type DiagnosticCode =
  | 'TOOL_SCHEMA_BLOAT'
  | 'TOOL_OUTPUT_BLOAT'
  | 'CONTEXT_PRESSURE'
  | 'REPEATED_TOOL_LOOP'
  | 'HIGH_COST_CALL'
  | 'EMPTY_RESPONSE'
  | 'PII_DETECTED'
  | 'CACHE_PREFIX_BROKEN'
  | 'CACHE_CONTROL_MISSED'
  | 'CACHE_CONTROL_INVALID';

export type RedactionRuleId =
  | 'openai_key'
  | 'anthropic_key'
  | 'github_token'
  | 'aws_key'
  | 'jwt'
  | 'bearer_token'
  | 'email'
  | 'credit_card'
  | 'ssn';

export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
  parsedArguments?: unknown;
}

export interface ToolDefinition {
  name: string;
  description?: string;
  parameters?: unknown;
}

export interface NormalizedMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  name?: string;
  toolCallId?: string;
  toolCalls?: ToolCall[];
  thinking?: string;
}

export interface ContextBreakdown {
  systemTokens: number;
  toolSchemaTokens: number;
  historyTokens: number;
  toolOutputTokens: number;
  currentUserTokens: number;
  totalInputTokens: number;
  contextLimit: number;
  utilizationPct: number;
}

export interface DiagnosticWarning {
  code: DiagnosticCode;
  severity: DiagnosticSeverity;
  title: string;
  detail: string;
  recommendation: string;
  metricValue?: number;
}

export interface TraceRecord {
  id: string;
  sessionId: string;
  parentTraceId?: string | null;
  agentName: string;
  provider: Provider;
  model: string;
  endpoint: string;
  method: string;
  status: TraceStatus;
  httpStatus: number;
  streamed: boolean;
  cacheHit: boolean;
  chaosInjected: boolean;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  ttftMs: number | null;
  tps: number | null;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  /** Prompt-cache write tokens (Anthropic `cache_creation_input_tokens`). Included in inputTokens. */
  cacheCreationTokens?: number;
  totalTokens: number;
  costUsd: number;
  temperature: number | null;
  systemPrompt: string;
  messages: NormalizedMessage[];
  tools: ToolDefinition[];
  outputText: string;
  outputThinking: string;
  outputToolCalls: ToolCall[];
  contextBreakdown: ContextBreakdown;
  warnings: DiagnosticWarning[];
  redactionCount: number;
  redactedCategories: RedactionRuleId[];
  tags: string[];
  starred: boolean;
  notes: string;
  requestHeaders: Record<string, string>;
  requestBody: unknown;
  responseBody: unknown;
  errorMessage: string | null;
}

export interface TraceSummary {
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
  startedAt: string;
  durationMs: number;
  ttftMs: number | null;
  tps: number | null;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  costUsd: number;
  warningCount: number;
  highestSeverity: DiagnosticSeverity | null;
  redactionCount: number;
  tags: string[];
  starred: boolean;
  previewInput: string;
  previewOutput: string;
}

export interface SessionSummary {
  sessionId: string;
  agentNames: string[];
  providers: Provider[];
  models: string[];
  traceCount: number;
  errorCount: number;
  warningCount: number;
  totalTokens: number;
  totalCostUsd: number;
  totalDurationMs: number;
  startedAt: string;
  lastActivityAt: string;
  peakContextPct: number;
}

export interface SessionSpan {
  traceId: string;
  parentTraceId?: string | null;
  agentName: string;
  provider: Provider;
  model: string;
  status: TraceStatus;
  httpStatus: number;
  startedAt: string;
  durationMs: number;
  offsetMs: number;
  ttftMs: number | null;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  cumulativeCostUsd: number;
  contextUtilizationPct: number;
  warnings: DiagnosticWarning[];
  toolCallCount: number;
  previewInput: string;
  previewOutput: string;
}

export interface CacheBreakAnalysis {
  brokeCache: boolean;
  previousTraceId: string;
  sharedPrefixChars: number;
  divergeOffset: number;
  divergeLine: number;
  reason: string;
  suspectedPattern:
    | 'timestamp'
    | 'uuid'
    | 'request_id'
    | 'tool_schema_order'
    | 'tool_schema_edit'
    | 'message_prefix'
    | 'dynamic_edit'
    | 'none';
  wastedTokens: number;
  estimatedWastedUsd: number;
  prevSnippet: string;
  currSnippet: string;
}

export interface SessionWaterfall {
  session: SessionSummary;
  spans: SessionSpan[];
  cacheHealth?: {
    totalChecked: number;
    brokenCount: number;
    totalWastedTokens: number;
    totalWastedUsd: number;
    breaks: Array<{ traceId: string; analysis: CacheBreakAnalysis }>;
  };
}

export interface CassetteRecord {
  id: string;
  cacheKey: string;
  provider: Provider;
  model: string;
  endpoint: string;
  streamed: boolean;
  httpStatus: number;
  responseHeaders: Record<string, string>;
  responseBody: unknown;
  sseChunks: string[] | null;
  inputTokens: number;
  outputTokens: number;
  hitCount: number;
  createdAt: string;
  lastUsedAt: string;
}

export interface ChaosConfig {
  enabled: boolean;
  failureRate: number; // 0.0 to 1.0
  statusCodes: number[]; // e.g. [429, 500, 503]
  latencyMs: number;
  latencyJitterMs: number;
  corruptStream: boolean;
}

export interface RedactionConfig {
  enabled: boolean;
  rules: Record<RedactionRuleId, boolean>;
}

export interface UpstreamUrls {
  openai: string;
  anthropic: string;
  gemini: string;
  ollama: string;
  mcp?: string;
  azure?: string;
  bedrock?: string;
}

export type GuardrailRule =
  | 'SESSION_BUDGET'
  | 'DAILY_BUDGET'
  | 'TOOL_LOOP'
  | 'PII_LEAK';

export interface GuardrailConfig {
  enabled: boolean;
  maxSessionCostUsd: number;
  maxDailyCostUsd: number;
  maxRepeatedToolCalls: number;
  alertOnPiiLeak: boolean;
  blockOnBudgetExceeded: boolean;
  webhookUrl: string;
}

export interface GuardrailAlert {
  id: string;
  severity: DiagnosticSeverity;
  rule: GuardrailRule;
  title: string;
  message: string;
  sessionId: string | null;
  traceId: string | null;
  metricValue: number;
  threshold: number;
  acknowledged: boolean;
  createdAt: string;
}

export interface PromptVersion {
  version: number;
  content: string;
  model: string;
  temperature: number | null;
  commitMessage: string;
  createdAt: string;
}

export interface PromptTemplate {
  id: string;
  name: string;
  description: string;
  tags: string[];
  currentVersion: number;
  versions: PromptVersion[];
  createdAt: string;
  updatedAt: string;
}

export interface CustomModelPricing {
  provider?: Provider;
  inputPer1M: number;
  outputPer1M: number;
  cachedInputPer1M?: number;
  contextLimit?: number;
}

export type BreakpointPhase = 'request' | 'response' | 'both';

export interface BreakpointRule {
  id: string;
  name: string;
  enabled: boolean;
  phase?: BreakpointPhase;
  provider?: Provider | 'all';
  modelContains?: string;
  agentContains?: string;
  toolNameContains?: string;
}

export interface BreakpointConfig {
  enabled: boolean;
  timeoutSec: number;
  rules: BreakpointRule[];
}

export interface PendingBreakpoint {
  id: string;
  traceId: string;
  ruleId: string;
  ruleName: string;
  phase?: 'request' | 'response';
  sessionId: string;
  agentName: string;
  provider: Provider;
  model: string;
  endpoint: string;
  method: string;
  headers: Record<string, string>;
  requestBody: unknown;
  responseStatusCode?: number;
  responseBody?: unknown;
  createdAt: string;
  expiresAt: string;
}

export interface BreakpointResolution {
  action: 'resume' | 'mock' | 'abort';
  modifiedBody?: unknown;
  modifiedStatusCode?: number;
  mockStatusCode?: number;
  mockBody?: unknown;
  abortStatusCode?: number;
  abortMessage?: string;
}

export interface RoutingConfig {
  enabled: boolean;
  aliases: Record<string, string>;
  fallbackChains: Record<string, string[]>;
  maxRetries: number;
  retryDelayMs: number;
  smartCostRouting: boolean;
  smartCostThresholdTokens: number;
  smartCostTargetModel: string;
}

export interface RetentionConfig {
  enabled: boolean;
  maxAgeDays: number;
  maxTraces: number;
  keepStarred: boolean;
}

export interface SecurityConfig {
  allowPrivateUpstreams: boolean;
  maxBodyBytes: number;
  requireAuthToken: boolean;
  /**
   * When true and proxyMode === 'replay', a cassette miss returns HTTP 404 instead of
   * silently forwarding the request to the live (paid) upstream API.
   */
  strictReplay?: boolean;
  /** Upstream request timeout in milliseconds (0 = no timeout). Defaults to 600000 (10 min). */
  upstreamTimeoutMs?: number;
}

export interface DbHealthStats {
  dbPath: string;
  dbSizeBytes: number;
  fts5Enabled: boolean;
  counts: {
    traces: number;
    sessions: number;
    cassettes: number;
    evalSuites: number;
    evalRuns: number;
    alerts: number;
    prompts: number;
  };
  oldestTraceAt: string | null;
  newestTraceAt: string | null;
}

export interface GlassboxSettings {
  proxyMode: ProxyMode;
  chaos: ChaosConfig;
  redaction: RedactionConfig;
  upstreams: UpstreamUrls;
  guardrails: GuardrailConfig;
  routing: RoutingConfig;
  breakpoints: BreakpointConfig;
  retention: RetentionConfig;
  security: SecurityConfig;
  customPricing: Record<string, CustomModelPricing>;
}

export type EvalAssertionType =
  | 'contains'
  | 'not_contains'
  | 'regex'
  | 'json_valid'
  | 'json_has_keys'
  | 'tool_called'
  | 'max_latency_ms'
  | 'max_ttft_ms'
  | 'max_tokens'
  | 'max_cost_usd'
  | 'no_pii_leaked'
  | 'llm_judge';

export interface EvalAssertion {
  type: EvalAssertionType;
  value?: string | number | string[];
  caseSensitive?: boolean;
  threshold?: number;
}

export interface EvalCase {
  id: string;
  name: string;
  description?: string;
  traceId?: string;
  model?: string;
  systemPrompt?: string;
  inputPrompt?: string;
  assertions: EvalAssertion[];
}

export interface EvalSuite {
  id: string;
  name: string;
  description: string;
  createdAt: string;
  updatedAt: string;
  cases: EvalCase[];
}

export interface EvalAssertionResult {
  assertion: EvalAssertion;
  passed: boolean;
  message: string;
  /** How an `llm_judge` assertion was scored: a real LLM call or the offline heuristic rubric. */
  judgeMode?: 'llm' | 'heuristic';
}

export interface EvalCaseResult {
  caseId: string;
  caseName: string;
  traceId: string | null;
  passed: boolean;
  durationMs: number;
  costUsd: number;
  assertions: EvalAssertionResult[];
}

export interface EvalRunResult {
  id: string;
  suiteId: string;
  suiteName: string;
  startedAt: string;
  completedAt: string;
  totalCases: number;
  passedCases: number;
  failedCases: number;
  passRatePct: number;
  totalCostUsd: number;
  caseResults: EvalCaseResult[];
}

export interface DiffLine {
  type: 'equal' | 'added' | 'removed';
  text: string;
  leftLine: number | null;
  rightLine: number | null;
}

export interface ReplayRequest {
  sourceTraceId: string;
  model?: string;
  temperature?: number | null;
  systemPrompt?: string;
  messages?: NormalizedMessage[];
  simulate?: boolean;
}

export interface ReplayDiffResult {
  baseTrace: TraceRecord;
  replayedTrace: TraceRecord;
  lines: DiffLine[];
  stats: {
    addedLines: number;
    removedLines: number;
    unchangedLines: number;
    similarityPct: number;
    costDeltaUsd: number;
    tokenDelta: number;
    latencyDeltaMs: number;
  };
}

export interface AnalyticsSummary {
  totals: {
    totalTraces: number;
    totalSessions: number;
    totalCostUsd: number;
    savedCostUsd: number;
    totalInputTokens: number;
    totalOutputTokens: number;
    totalCachedTokens: number;
    errorRatePct: number;
    cacheHitRatePct: number;
    avgDurationMs: number;
    p50DurationMs: number;
    p95DurationMs: number;
    p99DurationMs: number;
    avgTtftMs: number;
    totalRedactions: number;
  };
  byModel: Array<{
    model: string;
    provider: Provider;
    traces: number;
    costUsd: number;
    inputTokens: number;
    outputTokens: number;
    avgDurationMs: number;
  }>;
  byHour: Array<{
    bucket: string;
    traces: number;
    costUsd: number;
    errors: number;
    tokens: number;
  }>;
  warningsByCode: Array<{
    code: DiagnosticCode;
    count: number;
  }>;
  topSessions: SessionSummary[];
}

export interface EvalMatrixTarget {
  label: string;
  model: string;
  systemPromptOverride?: string;
  temperature?: number | null;
}

export interface EvalMatrixCell {
  targetLabel: string;
  model: string;
  caseId: string;
  caseName: string;
  passed: boolean;
  scorePct: number;
  durationMs: number;
  costUsd: number;
  outputPreview: string;
  assertions: EvalAssertionResult[];
}

export interface EvalMatrixResult {
  id: string;
  suiteId: string;
  suiteName: string;
  startedAt: string;
  completedAt: string;
  targets: Array<{
    label: string;
    model: string;
    passedCases: number;
    totalCases: number;
    passRatePct: number;
    totalCostUsd: number;
    avgDurationMs: number;
  }>;
  cells: EvalMatrixCell[];
}

export interface TracePeriod {
  from?: string;
  until?: string;
}

export interface TraceFilters extends TracePeriod {
  summary?: boolean;
  q?: string;
  provider?: Provider | 'all';
  model?: string;
  status?: TraceStatus | 'all';
  sessionId?: string;
  hasWarnings?: boolean;
  replayedOnly?: boolean;
  starredOnly?: boolean;
  sortBy?: 'started_at' | 'cost_usd' | 'duration_ms' | 'total_tokens';
  sortDir?: 'asc' | 'desc';
  limit?: number;
  offset?: number;
}
