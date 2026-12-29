import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { analyzeSessionCacheHealth } from '../core/cache-analyzer.js';
import { DEFAULT_CHAOS_CONFIG } from '../core/chaos.js';
import { DEFAULT_GUARDRAIL_CONFIG } from '../core/guardrails.js';
import { setCustomPricingOverrides } from '../core/pricing.js';
import { DEFAULT_REDACTION_CONFIG } from '../core/redactor.js';
import { DEFAULT_ROUTING_CONFIG } from '../core/routing.js';
import { DEFAULT_SECURITY_CONFIG } from '../core/security.js';
import type {
  AnalyticsSummary,
  BreakpointConfig,
  CassetteRecord,
  DbHealthStats,
  DiagnosticCode,
  DiagnosticSeverity,
  EvalRunResult,
  EvalSuite,
  GlassboxSettings,
  GuardrailAlert,
  GuardrailRule,
  PromptTemplate,
  PromptVersion,
  Provider,
  RetentionConfig,
  SessionSpan,
  SessionSummary,
  SessionWaterfall,
  TraceFilters,
  TracePeriod,
  TraceRecord,
  TraceStatus,
  TraceSummary,
} from '../core/types.js';
import { openSqliteDatabase, type SqliteDatabase } from './sqlite-adapter.js';

export const DEFAULT_BREAKPOINT_CONFIG: BreakpointConfig = {
  enabled: false,
  timeoutSec: 120,
  rules: [
    {
      id: 'bp_default_tools',
      name: 'Pause tool-enabled OpenAI / Anthropic calls',
      enabled: false,
      phase: 'request',
      provider: 'all',
      modelContains: '',
      agentContains: '',
      toolNameContains: '',
    },
  ],
};

export const DEFAULT_RETENTION_CONFIG: RetentionConfig = {
  enabled: false,
  maxAgeDays: 30,
  maxTraces: 5000,
  keepStarred: true,
};

export const DEFAULT_SETTINGS: GlassboxSettings = {
  proxyMode: 'passthrough',
  chaos: { ...DEFAULT_CHAOS_CONFIG },
  redaction: {
    enabled: DEFAULT_REDACTION_CONFIG.enabled,
    rules: { ...DEFAULT_REDACTION_CONFIG.rules },
  },
  upstreams: {
    openai: process.env.OPENAI_BASE_URL || 'https://api.openai.com',
    anthropic: process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com',
    gemini: process.env.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com',
    ollama: process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434',
    mcp: process.env.MCP_BASE_URL || 'http://127.0.0.1:3000',
    azure: process.env.AZURE_OPENAI_ENDPOINT || '',
    bedrock: process.env.AWS_BEDROCK_ENDPOINT || '',
  },
  guardrails: { ...DEFAULT_GUARDRAIL_CONFIG },
  routing: {
    ...DEFAULT_ROUTING_CONFIG,
    aliases: { ...DEFAULT_ROUTING_CONFIG.aliases },
    fallbackChains: { ...DEFAULT_ROUTING_CONFIG.fallbackChains },
  },
  breakpoints: {
    ...DEFAULT_BREAKPOINT_CONFIG,
    rules: DEFAULT_BREAKPOINT_CONFIG.rules.map((r) => ({ ...r })),
  },
  retention: { ...DEFAULT_RETENTION_CONFIG },
  security: { ...DEFAULT_SECURITY_CONFIG },
  customPricing: {},
};

function safeJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function escapeLike(raw: string): string {
  return raw.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

const TRACE_SUMMARY_COLUMNS = `
  id, session_id, parent_trace_id, agent_name, provider, model, endpoint,
  status, http_status, streamed, cache_hit, chaos_injected, started_at,
  duration_ms, ttft_ms, tps, input_tokens, output_tokens, total_tokens,
  cost_usd, system_prompt, messages_json, output_text, output_tool_calls_json,
  warnings_json, redaction_count, tags_json, starred, error_message
`;

const SESSION_AGG_COLUMNS = `
  session_id, agent_name, provider, model, status, warnings_json,
  total_tokens, cost_usd, duration_ms, started_at, context_breakdown_json
`;

const ANALYTICS_COLUMNS = `
  id, session_id, provider, model, status, cache_hit, started_at,
  duration_ms, ttft_ms, input_tokens, output_tokens, cached_tokens,
  total_tokens, cost_usd, warnings_json, redaction_count
`;

function periodQuery({ from, until }: TracePeriod) {
  const clauses: string[] = [];
  const params: string[] = [];
  if (from) { clauses.push('started_at >= ?'); params.push(from); }
  if (until) { clauses.push('started_at < ?'); params.push(until); }
  return { clauses, params, where: clauses.length ? 'WHERE ' + clauses.join(' AND ') : '' };
}

interface TracePage {
  items: TraceSummary[];
  total: number;
  summary?: { spend: number; tokens: number; errors: number; latency: number; failedSpend: number };
}

export class GlassboxStore {
  private readonly db: SqliteDatabase;
  public readonly dbPath: string;
  public fts5Enabled = false;

  constructor(dbPath = ':memory:') {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    }
    this.db = openSqliteDatabase(dbPath);
    this.migrate();
    // Apply saved custom pricing overrides into runtime pricing table
    setCustomPricingOverrides(this.getSettings().customPricing);
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS traces (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        parent_trace_id TEXT,
        agent_name TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        method TEXT NOT NULL,
        status TEXT NOT NULL,
        http_status INTEGER NOT NULL,
        streamed INTEGER NOT NULL DEFAULT 0,
        cache_hit INTEGER NOT NULL DEFAULT 0,
        chaos_injected INTEGER NOT NULL DEFAULT 0,
        started_at TEXT NOT NULL,
        completed_at TEXT NOT NULL,
        duration_ms INTEGER NOT NULL,
        ttft_ms INTEGER,
        tps REAL,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cached_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        temperature REAL,
        system_prompt TEXT NOT NULL DEFAULT '',
        messages_json TEXT NOT NULL DEFAULT '[]',
        tools_json TEXT NOT NULL DEFAULT '[]',
        output_text TEXT NOT NULL DEFAULT '',
        output_thinking TEXT NOT NULL DEFAULT '',
        output_tool_calls_json TEXT NOT NULL DEFAULT '[]',
        context_breakdown_json TEXT NOT NULL DEFAULT '{}',
        warnings_json TEXT NOT NULL DEFAULT '[]',
        redaction_count INTEGER NOT NULL DEFAULT 0,
        redacted_categories_json TEXT NOT NULL DEFAULT '[]',
        tags_json TEXT NOT NULL DEFAULT '[]',
        starred INTEGER NOT NULL DEFAULT 0,
        notes TEXT NOT NULL DEFAULT '',
        request_headers_json TEXT NOT NULL DEFAULT '{}',
        request_body_json TEXT NOT NULL DEFAULT '{}',
        response_body_json TEXT NOT NULL DEFAULT '{}',
        error_message TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_traces_started_at ON traces(started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_traces_session_id ON traces(session_id);
      CREATE INDEX IF NOT EXISTS idx_traces_provider ON traces(provider);
      CREATE INDEX IF NOT EXISTS idx_traces_model ON traces(model);
      CREATE INDEX IF NOT EXISTS idx_traces_status ON traces(status);

      CREATE TABLE IF NOT EXISTS cassettes (
        id TEXT PRIMARY KEY,
        cache_key TEXT UNIQUE NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        streamed INTEGER NOT NULL DEFAULT 0,
        http_status INTEGER NOT NULL DEFAULT 200,
        response_headers_json TEXT NOT NULL DEFAULT '{}',
        response_body_json TEXT NOT NULL DEFAULT '{}',
        sse_chunks_json TEXT,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        hit_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        last_used_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_cassettes_key ON cassettes(cache_key);

      CREATE TABLE IF NOT EXISTS eval_suites (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        cases_json TEXT NOT NULL DEFAULT '[]'
      );

      CREATE TABLE IF NOT EXISTS eval_runs (
        id TEXT PRIMARY KEY,
        suite_id TEXT NOT NULL,
        suite_name TEXT NOT NULL,
        started_at TEXT NOT NULL,
        completed_at TEXT NOT NULL,
        total_cases INTEGER NOT NULL,
        passed_cases INTEGER NOT NULL,
        failed_cases INTEGER NOT NULL,
        pass_rate_pct REAL NOT NULL,
        total_cost_usd REAL NOT NULL DEFAULT 0,
        case_results_json TEXT NOT NULL DEFAULT '[]'
      );

      CREATE INDEX IF NOT EXISTS idx_eval_runs_started_at ON eval_runs(started_at DESC);

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS alerts (
        id TEXT PRIMARY KEY,
        severity TEXT NOT NULL,
        rule TEXT NOT NULL,
        title TEXT NOT NULL,
        message TEXT NOT NULL,
        session_id TEXT,
        trace_id TEXT,
        metric_value REAL NOT NULL DEFAULT 0,
        threshold REAL NOT NULL DEFAULT 0,
        acknowledged INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_alerts_created_at ON alerts(created_at DESC);

      CREATE TABLE IF NOT EXISTS prompts (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        tags_json TEXT NOT NULL DEFAULT '[]',
        current_version INTEGER NOT NULL DEFAULT 1,
        versions_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_prompts_updated_at ON prompts(updated_at DESC);
    `);

    // Idempotent column migrations for existing databases
    const traceCols = this.db.prepare('PRAGMA table_info(traces)').all();
    const colNames = new Set(traceCols.map((c) => String(c.name)));
    if (!colNames.has('starred')) {
      this.db.exec('ALTER TABLE traces ADD COLUMN starred INTEGER NOT NULL DEFAULT 0;');
    }
    if (!colNames.has('notes')) {
      this.db.exec("ALTER TABLE traces ADD COLUMN notes TEXT NOT NULL DEFAULT '';");
    }
    if (!colNames.has('cache_creation_tokens')) {
      this.db.exec(
        'ALTER TABLE traces ADD COLUMN cache_creation_tokens INTEGER NOT NULL DEFAULT 0;',
      );
    }

    const existing = this.db
      .prepare('SELECT value_json FROM settings WHERE key = ?')
      .get('global');
    if (!existing) {
      this.db
        .prepare('INSERT INTO settings (key, value_json) VALUES (?, ?)')
        .run('global', JSON.stringify(DEFAULT_SETTINGS));
    }

    // FTS5 Full-Text Search index for sub-millisecond trace queries
    try {
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS traces_fts USING fts5(
          trace_id UNINDEXED,
          agent_name,
          model,
          session_id,
          system_prompt,
          messages_text,
          output_text,
          tags_text,
          notes
        );
      `);
      this.fts5Enabled = true;

      // Backfill FTS5 index if traces exist but FTS table is empty
      const ftsCountRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM traces_fts').get();
      const traceCountRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM traces').get();
      if (Number(ftsCountRow?.cnt ?? 0) === 0 && Number(traceCountRow?.cnt ?? 0) > 0) {
        const allRows = this.db.prepare('SELECT * FROM traces').all();
        for (const row of allRows) {
          this.syncTraceFts(this.mapRowToTrace(row));
        }
      }
    } catch {
      this.fts5Enabled = false;
    }
  }

  private syncTraceFts(trace: TraceRecord): void {
    if (!this.fts5Enabled) return;
    try {
      this.db.prepare('DELETE FROM traces_fts WHERE trace_id = ?').run(trace.id);
      const messagesText = trace.messages
        .map((m) => `${m.role}: ${m.content}`)
        .join('\n')
        .slice(0, 24_000);
      const outputSearchText = [trace.outputText || '', trace.errorMessage || '']
        .filter(Boolean)
        .join('\n')
        .slice(0, 24_000);
      this.db
        .prepare(
          `INSERT INTO traces_fts (
            trace_id, agent_name, model, session_id, system_prompt, messages_text, output_text, tags_text, notes
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          trace.id,
          trace.agentName,
          trace.model,
          trace.sessionId,
          (trace.systemPrompt || '').slice(0, 16_000),
          messagesText,
          outputSearchText,
          (trace.tags || []).join(' '),
          trace.notes || '',
        );
    } catch {
      // Never break trace writes if FTS indexing fails
    }
  }

  close(): void {
    this.db.close();
  }

  // --- Settings ---

  getSettings(): GlassboxSettings {
    const row = this.db
      .prepare('SELECT value_json FROM settings WHERE key = ?')
      .get('global');
    const saved = safeJson<Partial<GlassboxSettings>>(row?.value_json, {});
    return {
      proxyMode: saved.proxyMode ?? DEFAULT_SETTINGS.proxyMode,
      chaos: { ...DEFAULT_SETTINGS.chaos, ...(saved.chaos ?? {}) },
      redaction: {
        enabled: saved.redaction?.enabled ?? DEFAULT_SETTINGS.redaction.enabled,
        rules: {
          ...DEFAULT_SETTINGS.redaction.rules,
          ...(saved.redaction?.rules ?? {}),
        },
      },
      upstreams: { ...DEFAULT_SETTINGS.upstreams, ...(saved.upstreams ?? {}) },
      guardrails: { ...DEFAULT_SETTINGS.guardrails, ...(saved.guardrails ?? {}) },
      routing: {
        ...DEFAULT_SETTINGS.routing,
        ...(saved.routing ?? {}),
        aliases: {
          ...DEFAULT_SETTINGS.routing.aliases,
          ...(saved.routing?.aliases ?? {}),
        },
        fallbackChains: {
          ...DEFAULT_SETTINGS.routing.fallbackChains,
          ...(saved.routing?.fallbackChains ?? {}),
        },
      },
      breakpoints: {
        ...DEFAULT_SETTINGS.breakpoints,
        ...(saved.breakpoints ?? {}),
        rules: Array.isArray(saved.breakpoints?.rules)
          ? saved.breakpoints.rules
          : DEFAULT_SETTINGS.breakpoints.rules,
      },
      retention: { ...DEFAULT_SETTINGS.retention, ...(saved.retention ?? {}) },
      security: { ...DEFAULT_SETTINGS.security, ...(saved.security ?? {}) },
      customPricing: saved.customPricing ?? {},
    };
  }

  updateSettings(patch: Partial<GlassboxSettings>): GlassboxSettings {
    const current = this.getSettings();
    const next: GlassboxSettings = {
      proxyMode: patch.proxyMode ?? current.proxyMode,
      chaos: patch.chaos ? { ...current.chaos, ...patch.chaos } : current.chaos,
      redaction: patch.redaction
        ? {
            enabled: patch.redaction.enabled ?? current.redaction.enabled,
            rules: { ...current.redaction.rules, ...(patch.redaction.rules ?? {}) },
          }
        : current.redaction,
      upstreams: patch.upstreams
        ? { ...current.upstreams, ...patch.upstreams }
        : current.upstreams,
      guardrails: patch.guardrails
        ? { ...current.guardrails, ...patch.guardrails }
        : current.guardrails,
      routing: patch.routing
        ? {
            ...current.routing,
            ...patch.routing,
            aliases:
              patch.routing.aliases !== undefined
                ? patch.routing.aliases
                : current.routing.aliases,
            fallbackChains:
              patch.routing.fallbackChains !== undefined
                ? patch.routing.fallbackChains
                : current.routing.fallbackChains,
          }
        : current.routing,
      breakpoints: patch.breakpoints
        ? {
            ...current.breakpoints,
            ...patch.breakpoints,
            rules:
              patch.breakpoints.rules !== undefined
                ? patch.breakpoints.rules
                : current.breakpoints.rules,
          }
        : current.breakpoints,
      retention: patch.retention
        ? { ...current.retention, ...patch.retention }
        : current.retention,
      security: patch.security
        ? { ...current.security, ...patch.security }
        : current.security,
      customPricing:
        patch.customPricing !== undefined
          ? patch.customPricing
          : current.customPricing,
    };

    this.db
      .prepare('INSERT OR REPLACE INTO settings (key, value_json) VALUES (?, ?)')
      .run('global', JSON.stringify(next));

    setCustomPricingOverrides(next.customPricing);
    return next;
  }

  // --- Traces ---

  insertTrace(trace: TraceRecord): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO traces (
          id, session_id, parent_trace_id, agent_name, provider, model, endpoint, method,
          status, http_status, streamed, cache_hit, chaos_injected, started_at, completed_at,
          duration_ms, ttft_ms, tps, input_tokens, output_tokens, cached_tokens, cache_creation_tokens,
          total_tokens, cost_usd, temperature, system_prompt, messages_json, tools_json, output_text,
          output_thinking, output_tool_calls_json, context_breakdown_json, warnings_json,
          redaction_count, redacted_categories_json, tags_json, starred, notes, request_headers_json,
          request_body_json, response_body_json, error_message
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        trace.id,
        trace.sessionId,
        trace.parentTraceId ?? null,
        trace.agentName,
        trace.provider,
        trace.model,
        trace.endpoint,
        trace.method,
        trace.status,
        trace.httpStatus,
        trace.streamed ? 1 : 0,
        trace.cacheHit ? 1 : 0,
        trace.chaosInjected ? 1 : 0,
        trace.startedAt,
        trace.completedAt,
        trace.durationMs,
        trace.ttftMs,
        trace.tps,
        trace.inputTokens,
        trace.outputTokens,
        trace.cachedTokens,
        trace.cacheCreationTokens ?? 0,
        trace.totalTokens,
        trace.costUsd,
        trace.temperature,
        trace.systemPrompt,
        JSON.stringify(trace.messages),
        JSON.stringify(trace.tools),
        trace.outputText,
        trace.outputThinking,
        JSON.stringify(trace.outputToolCalls),
        JSON.stringify(trace.contextBreakdown),
        JSON.stringify(trace.warnings),
        trace.redactionCount,
        JSON.stringify(trace.redactedCategories),
        JSON.stringify(trace.tags),
        trace.starred ? 1 : 0,
        trace.notes ?? '',
        JSON.stringify(trace.requestHeaders),
        JSON.stringify(trace.requestBody ?? {}),
        JSON.stringify(trace.responseBody ?? {}),
        trace.errorMessage,
      );
    this.syncTraceFts(trace);
  }

  countTraces(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS cnt FROM traces').get();
    return Number(row?.cnt ?? 0);
  }

  updateTraceMeta(
    id: string,
    patch: { starred?: boolean; notes?: string; tags?: string[] },
  ): TraceRecord | null {
    const existing = this.getTrace(id);
    if (!existing) return null;

    const nextStarred = patch.starred !== undefined ? patch.starred : existing.starred;
    const nextNotes = patch.notes !== undefined ? patch.notes : existing.notes;
    const nextTags = patch.tags !== undefined ? patch.tags : existing.tags;

    this.db
      .prepare('UPDATE traces SET starred = ?, notes = ?, tags_json = ? WHERE id = ?')
      .run(nextStarred ? 1 : 0, nextNotes, JSON.stringify(nextTags), id);

    const updated = this.getTrace(id);
    if (updated) this.syncTraceFts(updated);
    return updated;
  }

  getLatestTraceForSession(sessionId: string, excludeTraceId?: string): TraceRecord | null {
    const row = excludeTraceId
      ? this.db
          .prepare(
            'SELECT * FROM traces WHERE session_id = ? AND id != ? ORDER BY started_at DESC LIMIT 1',
          )
          .get(sessionId, excludeTraceId)
      : this.db
          .prepare('SELECT * FROM traces WHERE session_id = ? ORDER BY started_at DESC LIMIT 1')
          .get(sessionId);
    return row ? this.mapRowToTrace(row) : null;
  }

  getSessionCostUsd(sessionId: string): number {
    const row = this.db
      .prepare('SELECT COALESCE(SUM(cost_usd), 0) AS total FROM traces WHERE session_id = ?')
      .get(sessionId);
    return Number(row?.total ?? 0);
  }

  getDailyCostUsd(): number {
    const todayPrefix = new Date().toISOString().slice(0, 10);
    const row = this.db
      .prepare('SELECT COALESCE(SUM(cost_usd), 0) AS total FROM traces WHERE started_at LIKE ?')
      .get(`${todayPrefix}%`);
    return Number(row?.total ?? 0);
  }

  getTrace(id: string): TraceRecord | null {
    const row = this.db.prepare('SELECT * FROM traces WHERE id = ?').get(id);
    return row ? this.mapRowToTrace(row) : null;
  }

  deleteTrace(id: string): boolean {
    const existing = this.getTrace(id);
    if (!existing) return false;
    this.db.prepare('DELETE FROM traces WHERE id = ?').run(id);
    if (this.fts5Enabled) {
      try {
        this.db.prepare('DELETE FROM traces_fts WHERE trace_id = ?').run(id);
      } catch {
        // ignore
      }
    }
    return true;
  }

  clearTraces(): void {
    this.db.exec('DELETE FROM traces;');
    if (this.fts5Enabled) {
      try {
        this.db.exec('DELETE FROM traces_fts;');
      } catch {
        // ignore
      }
    }
  }

  pruneTraces(override?: Partial<RetentionConfig>): {
    deletedCount: number;
    remainingCount: number;
  } {
    const cfg: RetentionConfig = { ...this.getSettings().retention, ...(override ?? {}) };
    const beforeCount = this.countTraces();
    const starClause = cfg.keepStarred ? 'AND starred = 0' : '';

    const deleteBatch = (ids: string[]): void => {
      if (ids.length === 0) return;
      const chunkSize = 400;
      this.db.exec('BEGIN IMMEDIATE;');
      try {
        for (let i = 0; i < ids.length; i += chunkSize) {
          const chunk = ids.slice(i, i + chunkSize);
          const placeholders = chunk.map(() => '?').join(', ');
          this.db.prepare(`DELETE FROM traces WHERE id IN (${placeholders})`).run(...chunk);
          if (this.fts5Enabled) {
            try {
              this.db
                .prepare(`DELETE FROM traces_fts WHERE trace_id IN (${placeholders})`)
                .run(...chunk);
            } catch {
              // ignore FTS sync failure during prune
            }
          }
        }
        this.db.exec('COMMIT;');
      } catch (err) {
        try {
          this.db.exec('ROLLBACK;');
        } catch {
          // ignore rollback error
        }
        throw err;
      }
    };

    // 1. Delete traces older than maxAgeDays
    if (cfg.maxAgeDays > 0) {
      const cutoffIso = new Date(Date.now() - cfg.maxAgeDays * 86_400_000).toISOString();
      const oldRows = this.db
        .prepare(`SELECT id FROM traces WHERE started_at < ? ${starClause}`)
        .all(cutoffIso);
      deleteBatch(oldRows.map((r) => String(r.id)));
    }

    // 2. Cap maximum number of traces (keeping newest + starred if keepStarred)
    if (cfg.maxTraces > 0) {
      const currentCount = this.countTraces();
      const excess = currentCount - cfg.maxTraces;
      if (excess > 0) {
        const victims = this.db
          .prepare(
            `SELECT id FROM traces ${cfg.keepStarred ? 'WHERE starred = 0' : ''} ORDER BY started_at ASC LIMIT ?`,
          )
          .all(excess);
        deleteBatch(victims.map((v) => String(v.id)));
      }
    }

    const remainingCount = this.countTraces();
    return {
      deletedCount: Math.max(0, beforeCount - remainingCount),
      remainingCount,
    };
  }

  vacuum(): { beforeBytes: number; afterBytes: number } {
    const getSize = (): number => {
      if (this.dbPath === ':memory:') return 0;
      try {
        const mainSize = fs.existsSync(this.dbPath) ? fs.statSync(this.dbPath).size : 0;
        const walPath = `${this.dbPath}-wal`;
        const walSize = fs.existsSync(walPath) ? fs.statSync(walPath).size : 0;
        return mainSize + walSize;
      } catch {
        return 0;
      }
    };

    const beforeBytes = getSize();
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch {
      // ignore
    }
    this.db.exec('VACUUM;');
    const afterBytes = getSize();
    return { beforeBytes, afterBytes };
  }

  getDbHealth(): DbHealthStats {
    let dbSizeBytes = 0;
    if (this.dbPath !== ':memory:') {
      try {
        if (fs.existsSync(this.dbPath)) {
          dbSizeBytes += fs.statSync(this.dbPath).size;
        }
        const walPath = `${this.dbPath}-wal`;
        if (fs.existsSync(walPath)) {
          dbSizeBytes += fs.statSync(walPath).size;
        }
      } catch {
        // ignore
      }
    }

    const countTable = (sql: string): number =>
      Number(this.db.prepare(sql).get()?.cnt ?? 0);

    const bounds = this.db
      .prepare('SELECT MIN(started_at) AS oldest, MAX(started_at) AS newest FROM traces')
      .get();

    return {
      dbPath: this.dbPath,
      dbSizeBytes,
      fts5Enabled: this.fts5Enabled,
      counts: {
        traces: countTable('SELECT COUNT(*) AS cnt FROM traces'),
        sessions: countTable('SELECT COUNT(DISTINCT session_id) AS cnt FROM traces'),
        cassettes: countTable('SELECT COUNT(*) AS cnt FROM cassettes'),
        evalSuites: countTable('SELECT COUNT(*) AS cnt FROM eval_suites'),
        evalRuns: countTable('SELECT COUNT(*) AS cnt FROM eval_runs'),
        alerts: countTable('SELECT COUNT(*) AS cnt FROM alerts'),
        prompts: countTable('SELECT COUNT(*) AS cnt FROM prompts'),
      },
      oldestTraceAt: bounds?.oldest ? String(bounds.oldest) : null,
      newestTraceAt: bounds?.newest ? String(bounds.newest) : null,
    };
  }

  listTraces(filters: TraceFilters = {}): TracePage {
    const { clauses: baseClauses, params: baseParams } = periodQuery(filters);

    if (filters.provider && filters.provider !== 'all') {
      baseClauses.push('provider = ?');
      baseParams.push(filters.provider);
    }
    if (filters.model) {
      baseClauses.push("LOWER(model) LIKE ? ESCAPE '\\'");
      baseParams.push(`%${escapeLike(filters.model.toLowerCase())}%`);
    }
    if (filters.status && filters.status !== 'all') {
      baseClauses.push('status = ?');
      baseParams.push(filters.status);
    }
    if (filters.sessionId) {
      baseClauses.push('session_id = ?');
      baseParams.push(filters.sessionId);
    }
    if (filters.hasWarnings) {
      baseClauses.push("warnings_json != '[]'");
    }
    if (filters.replayedOnly) {
      baseClauses.push('parent_trace_id IS NOT NULL');
    }
    if (filters.starredOnly) {
      baseClauses.push('starred = 1');
    }

    const rawLimit =
      typeof filters.limit === 'number' && Number.isFinite(filters.limit)
        ? filters.limit
        : 100;
    const rawOffset =
      typeof filters.offset === 'number' && Number.isFinite(filters.offset)
        ? filters.offset
        : 0;
    const limit = Math.min(500, Math.max(1, Math.trunc(rawLimit)));
    const offset = Math.max(0, Math.trunc(rawOffset));

    const allowedSortCols: Record<string, string> = {
      started_at: 'started_at',
      cost_usd: 'cost_usd',
      duration_ms: 'duration_ms',
      total_tokens: 'total_tokens',
    };
    const sortCol = allowedSortCols[filters.sortBy ?? 'started_at'] ?? 'started_at';
    const sortDir = filters.sortDir === 'asc' ? 'ASC' : 'DESC';

    const runQuery = (useFts: boolean): TracePage => {
      const clauses = [...baseClauses];
      const params = [...baseParams];
      const rawQ = filters.q ? filters.q.replace(/\u0000/g, '').trim() : '';

      if (rawQ) {
        const needle = `%${escapeLike(rawQ.toLowerCase())}%`;
        const ftsQuery = useFts ? buildSafeFtsQuery(rawQ) : '';
        if (useFts && this.fts5Enabled && ftsQuery) {
          clauses.push(
            "(id IN (SELECT trace_id FROM traces_fts WHERE traces_fts MATCH ?) OR LOWER(id) LIKE ? ESCAPE '\\' OR LOWER(model) LIKE ? ESCAPE '\\')",
          );
          params.push(ftsQuery, needle, needle);
        } else {
          clauses.push(
            "(LOWER(id) LIKE ? ESCAPE '\\' OR LOWER(model) LIKE ? ESCAPE '\\' OR LOWER(agent_name) LIKE ? ESCAPE '\\' OR LOWER(session_id) LIKE ? ESCAPE '\\' OR LOWER(system_prompt) LIKE ? ESCAPE '\\' OR LOWER(messages_json) LIKE ? ESCAPE '\\' OR LOWER(output_text) LIKE ? ESCAPE '\\' OR LOWER(tags_json) LIKE ? ESCAPE '\\' OR LOWER(notes) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(error_message, '')) LIKE ? ESCAPE '\\')",
          );
          params.push(
            needle,
            needle,
            needle,
            needle,
            needle,
            needle,
            needle,
            needle,
            needle,
            needle,
          );
        }
      }

      const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      // Aggregate the same result set as the page, before LIMIT and OFFSET.
      const metrics = filters.summary ? `,
        SUM(cost_usd) AS spend, SUM(total_tokens) AS tokens, AVG(duration_ms) AS latency,
        SUM(status IN ('error','chaos_injected')) AS errors,
        SUM(CASE WHEN status IN ('error','chaos_injected') THEN cost_usd ELSE 0 END) AS failed` : '';
      const countRow = this.db
        .prepare(`SELECT COUNT(*) AS cnt${metrics} FROM traces ${whereSql}`)
        .get(...params);
      const total = Number(countRow?.cnt ?? 0);

      const rows = this.db
        .prepare(
          `SELECT ${TRACE_SUMMARY_COLUMNS} FROM traces ${whereSql} ORDER BY ${sortCol} ${sortDir} LIMIT ? OFFSET ?`,
        )
        .all(...params, limit, offset);

      const items = rows.map((r) => this.mapSummaryRow(r));
      if (!filters.summary) return { items, total };
      return { items, total, summary: {
        spend: Number(countRow?.spend ?? 0), tokens: Number(countRow?.tokens ?? 0),
        latency: Math.round(Number(countRow?.latency ?? 0)), errors: Number(countRow?.errors ?? 0),
        failedSpend: Number(countRow?.failed ?? 0),
      } };
    };

    try {
      return runQuery(true);
    } catch {
      // Defensive fallback if SQLite FTS5 rejects an unusual token sequence
      return runQuery(false);
    }
  }

  getAllTraces(limit = 500): TraceRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM traces ORDER BY started_at DESC LIMIT ?')
      .all(limit);
    return rows.map((r) => this.mapRowToTrace(r));
  }

  // --- Sessions & Waterfall ---

  listSessions(period: TracePeriod = {}): SessionSummary[] {
    const { where, params } = periodQuery(period);
    const rows = this.db
      .prepare(`SELECT ${SESSION_AGG_COLUMNS} FROM traces ${where} ORDER BY started_at ASC`)
      .all(...params);
    const bySession = new Map<string, Array<Record<string, unknown>>>();

    for (const row of rows) {
      const sid = String(row.session_id);
      const list = bySession.get(sid) ?? [];
      list.push(row);
      bySession.set(sid, list);
    }

    const summaries: SessionSummary[] = [];
    for (const [sessionId, sessionRows] of bySession.entries()) {
      summaries.push(this.buildSessionSummaryFromProjectedRows(sessionId, sessionRows));
    }

    return summaries.sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt));
  }

  getSessionSummary(sessionId: string): SessionSummary | null {
    const rows = this.db
      .prepare(`SELECT ${SESSION_AGG_COLUMNS} FROM traces WHERE session_id = ? ORDER BY started_at ASC`)
      .all(sessionId);
    if (rows.length === 0) return null;
    return this.buildSessionSummaryFromProjectedRows(sessionId, rows);
  }

  private buildSessionSummaryFromProjectedRows(
    sessionId: string,
    rows: Array<Record<string, unknown>>,
  ): SessionSummary {
    const agents = new Set<string>();
    const providers = new Set<Provider>();
    const models = new Set<string>();
    let errorCount = 0;
    let warningCount = 0;
    let totalTokens = 0;
    let totalCostUsd = 0;
    let totalDurationMs = 0;
    let peakContextPct = 0;

    for (const row of rows) {
      agents.add(String(row.agent_name));
      providers.add(String(row.provider) as Provider);
      models.add(String(row.model));
      const st = String(row.status);
      if (st === 'error' || st === 'chaos_injected') errorCount++;
      const warnings = safeJson<Array<unknown>>(row.warnings_json, []);
      warningCount += warnings.length;
      totalTokens += Number(row.total_tokens ?? 0);
      totalCostUsd += Number(row.cost_usd ?? 0);
      totalDurationMs += Number(row.duration_ms ?? 0);
      const ctx = safeJson<{ utilizationPct?: number }>(row.context_breakdown_json, {});
      const util = Number(ctx.utilizationPct ?? 0);
      if (util > peakContextPct) peakContextPct = util;
    }

    return {
      sessionId,
      agentNames: Array.from(agents),
      providers: Array.from(providers),
      models: Array.from(models),
      traceCount: rows.length,
      errorCount,
      warningCount,
      totalTokens,
      totalCostUsd: Math.round(totalCostUsd * 1_000_000) / 1_000_000,
      totalDurationMs,
      startedAt: String(rows[0]!.started_at),
      lastActivityAt: String(rows[rows.length - 1]!.started_at),
      peakContextPct,
    };
  }

  private buildSessionSummaryFromTraces(sessionId: string, traces: TraceRecord[]): SessionSummary {
    const agents = new Set<string>();
    const providers = new Set<Provider>();
    const models = new Set<string>();
    let errorCount = 0;
    let warningCount = 0;
    let totalTokens = 0;
    let totalCostUsd = 0;
    let totalDurationMs = 0;
    let peakContextPct = 0;

    for (const t of traces) {
      agents.add(t.agentName);
      providers.add(t.provider);
      models.add(t.model);
      if (t.status === 'error' || t.status === 'chaos_injected') errorCount++;
      warningCount += t.warnings.length;
      totalTokens += t.totalTokens;
      totalCostUsd += t.costUsd;
      totalDurationMs += t.durationMs;
      if (t.contextBreakdown.utilizationPct > peakContextPct) {
        peakContextPct = t.contextBreakdown.utilizationPct;
      }
    }

    return {
      sessionId,
      agentNames: Array.from(agents),
      providers: Array.from(providers),
      models: Array.from(models),
      traceCount: traces.length,
      errorCount,
      warningCount,
      totalTokens,
      totalCostUsd: Math.round(totalCostUsd * 1_000_000) / 1_000_000,
      totalDurationMs,
      startedAt: traces[0]!.startedAt,
      lastActivityAt: traces[traces.length - 1]!.startedAt,
      peakContextPct,
    };
  }

  getSessionWaterfall(sessionId: string): SessionWaterfall | null {
    const rows = this.db
      .prepare('SELECT * FROM traces WHERE session_id = ? ORDER BY started_at ASC')
      .all(sessionId);
    if (rows.length === 0) return null;

    const traces = rows.map((r) => this.mapRowToTrace(r));
    const baseMs = new Date(traces[0]!.startedAt).getTime();

    let cumulativeCost = 0;
    const spans: SessionSpan[] = traces.map((t) => {
      cumulativeCost += t.costUsd;
      const offsetMs = Math.max(0, new Date(t.startedAt).getTime() - baseMs);
      return {
        traceId: t.id,
        parentTraceId: t.parentTraceId,
        agentName: t.agentName,
        provider: t.provider,
        model: t.model,
        status: t.status,
        httpStatus: t.httpStatus,
        startedAt: t.startedAt,
        durationMs: t.durationMs,
        offsetMs,
        ttftMs: t.ttftMs,
        inputTokens: t.inputTokens,
        outputTokens: t.outputTokens,
        costUsd: t.costUsd,
        cumulativeCostUsd: Math.round(cumulativeCost * 1_000_000) / 1_000_000,
        contextUtilizationPct: t.contextBreakdown.utilizationPct,
        warnings: t.warnings,
        toolCallCount: t.outputToolCalls.length,
        previewInput: this.extractInputPreview(t),
        previewOutput: (t.outputText || t.errorMessage || '').slice(0, 140),
      };
    });

    const summary = this.buildSessionSummaryFromTraces(sessionId, traces);
    const cacheHealth = analyzeSessionCacheHealth(traces);
    return { session: summary, spans, cacheHealth };
  }

  // --- Analytics ---

  getAnalytics(period: TracePeriod = {}): AnalyticsSummary {
    const { where, params } = periodQuery(period);
    const rows = this.db
      .prepare(`SELECT ${ANALYTICS_COLUMNS} FROM traces ${where} ORDER BY started_at DESC LIMIT ?`)
      .all(...params, 5000);
    const sessions = this.listSessions(period);

    let totalCostUsd = 0;
    let savedCostUsd = 0;
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalCachedTokens = 0;
    let errorCount = 0;
    let cacheHits = 0;
    let totalRedactions = 0;
    const durations: number[] = [];
    const ttfts: number[] = [];

    const modelMap = new Map<
      string,
      {
        model: string;
        provider: Provider;
        traces: number;
        costUsd: number;
        inputTokens: number;
        outputTokens: number;
        totalDurationMs: number;
      }
    >();

    const hourMap = new Map<
      string,
      { bucket: string; traces: number; costUsd: number; errors: number; tokens: number }
    >();

    const warningMap = new Map<DiagnosticCode, number>();

    for (const row of rows) {
      const provider = String(row.provider) as Provider;
      const model = String(row.model);
      const status = String(row.status);
      const cacheHit = Boolean(row.cache_hit);
      const startedAt = String(row.started_at);
      const durationMs = Number(row.duration_ms ?? 0);
      const ttftMs =
        row.ttft_ms === null || row.ttft_ms === undefined ? null : Number(row.ttft_ms);
      const inputTokens = Number(row.input_tokens ?? 0);
      const outputTokens = Number(row.output_tokens ?? 0);
      const cachedTokens = Number(row.cached_tokens ?? 0);
      const totalTokens = Number(row.total_tokens ?? 0);
      const costUsd = Number(row.cost_usd ?? 0);
      const redactionCount = Number(row.redaction_count ?? 0);
      const warnings = safeJson<Array<{ code: DiagnosticCode }>>(row.warnings_json, []);

      totalCostUsd += costUsd;
      totalInputTokens += inputTokens;
      totalOutputTokens += outputTokens;
      totalCachedTokens += cachedTokens;
      totalRedactions += redactionCount;
      durations.push(durationMs);
      if (ttftMs !== null) ttfts.push(ttftMs);

      if (status === 'error' || status === 'chaos_injected') errorCount++;
      if (cacheHit) {
        cacheHits++;
        savedCostUsd += Math.max(0.0005, (totalTokens / 1_000_000) * 1.5);
      }

      const mKey = `${provider}::${model}`;
      const m = modelMap.get(mKey) ?? {
        model,
        provider,
        traces: 0,
        costUsd: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalDurationMs: 0,
      };
      m.traces++;
      m.costUsd += costUsd;
      m.inputTokens += inputTokens;
      m.outputTokens += outputTokens;
      m.totalDurationMs += durationMs;
      modelMap.set(mKey, m);

      const bucket = startedAt.slice(0, 13) + ':00';
      const h = hourMap.get(bucket) ?? { bucket, traces: 0, costUsd: 0, errors: 0, tokens: 0 };
      h.traces++;
      h.costUsd += costUsd;
      if (status === 'error' || status === 'chaos_injected') h.errors++;
      h.tokens += totalTokens;
      hourMap.set(bucket, h);

      for (const w of warnings) {
        warningMap.set(w.code, (warningMap.get(w.code) ?? 0) + 1);
      }
    }

    durations.sort((a, b) => a - b);
    const totalTraces = rows.length;
    const avgDurationMs =
      totalTraces > 0
        ? Math.round(durations.reduce((acc, d) => acc + d, 0) / totalTraces)
        : 0;
    const avgTtftMs =
      ttfts.length > 0
        ? Math.round(ttfts.reduce((acc, v) => acc + v, 0) / ttfts.length)
        : 0;

    return {
      totals: {
        totalTraces,
        totalSessions: sessions.length,
        totalCostUsd: Math.round(totalCostUsd * 1_000_000) / 1_000_000,
        savedCostUsd: Math.round(savedCostUsd * 1_000_000) / 1_000_000,
        totalInputTokens,
        totalOutputTokens,
        totalCachedTokens,
        errorRatePct:
          totalTraces > 0 ? Math.round((errorCount / totalTraces) * 1000) / 10 : 0,
        cacheHitRatePct:
          totalTraces > 0 ? Math.round((cacheHits / totalTraces) * 1000) / 10 : 0,
        avgDurationMs,
        p50DurationMs: percentile(durations, 0.5),
        p95DurationMs: percentile(durations, 0.95),
        p99DurationMs: percentile(durations, 0.99),
        avgTtftMs,
        totalRedactions,
      },
      byModel: Array.from(modelMap.values())
        .map((m) => ({
          model: m.model,
          provider: m.provider,
          traces: m.traces,
          costUsd: Math.round(m.costUsd * 1_000_000) / 1_000_000,
          inputTokens: m.inputTokens,
          outputTokens: m.outputTokens,
          avgDurationMs: Math.round(m.totalDurationMs / m.traces),
        }))
        .sort((a, b) => b.costUsd - a.costUsd || b.traces - a.traces),
      byHour: Array.from(hourMap.values()).sort((a, b) => a.bucket.localeCompare(b.bucket)),
      warningsByCode: Array.from(warningMap.entries())
        .map(([code, count]) => ({ code, count }))
        .sort((a, b) => b.count - a.count),
      topSessions: sessions.slice(0, 8),
    };
  }

  // --- Cassettes ---

  upsertCassette(cassette: CassetteRecord): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO cassettes (
          id, cache_key, provider, model, endpoint, streamed, http_status,
          response_headers_json, response_body_json, sse_chunks_json,
          input_tokens, output_tokens, hit_count, created_at, last_used_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        cassette.id,
        cassette.cacheKey,
        cassette.provider,
        cassette.model,
        cassette.endpoint,
        cassette.streamed ? 1 : 0,
        cassette.httpStatus,
        JSON.stringify(cassette.responseHeaders),
        JSON.stringify(cassette.responseBody ?? {}),
        cassette.sseChunks ? JSON.stringify(cassette.sseChunks) : null,
        cassette.inputTokens,
        cassette.outputTokens,
        cassette.hitCount,
        cassette.createdAt,
        cassette.lastUsedAt,
      );
  }

  findCassette(cacheKey: string): CassetteRecord | null {
    const row = this.db
      .prepare('SELECT * FROM cassettes WHERE cache_key = ?')
      .get(cacheKey);
    return row ? this.mapRowToCassette(row) : null;
  }

  recordCassetteHit(id: string): void {
    this.db
      .prepare('UPDATE cassettes SET hit_count = hit_count + 1, last_used_at = ? WHERE id = ?')
      .run(new Date().toISOString(), id);
  }

  listCassettes(): CassetteRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM cassettes ORDER BY last_used_at DESC')
      .all();
    return rows.map((r) => this.mapRowToCassette(r));
  }

  deleteCassette(id: string): boolean {
    const existing = this.db.prepare('SELECT id FROM cassettes WHERE id = ?').get(id);
    if (!existing) return false;
    this.db.prepare('DELETE FROM cassettes WHERE id = ?').run(id);
    return true;
  }

  clearCassettes(): void {
    this.db.exec('DELETE FROM cassettes;');
  }

  importCassettes(records: CassetteRecord[]): {
    importedCount: number;
    skippedCount: number;
  } {
    if (!Array.isArray(records) || records.length === 0) {
      return { importedCount: 0, skippedCount: 0 };
    }

    const validProviders = new Set<Provider>([
      'openai',
      'anthropic',
      'gemini',
      'ollama',
      'mcp',
      'azure',
      'bedrock',
      'custom',
    ]);

    let importedCount = 0;
    let skippedCount = 0;
    const now = new Date().toISOString();

    this.db.exec('BEGIN IMMEDIATE;');
    try {
      for (const raw of records as unknown[]) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          skippedCount++;
          continue;
        }
        const rec = raw as Partial<Record<keyof CassetteRecord, unknown>>;
        const cacheKey = typeof rec.cacheKey === 'string' ? rec.cacheKey.trim() : '';
        const providerRaw = typeof rec.provider === 'string' ? rec.provider.trim() : '';
        const model = typeof rec.model === 'string' ? rec.model.trim() : '';
        const endpoint = typeof rec.endpoint === 'string' ? rec.endpoint.trim() : '';

        if (
          !cacheKey ||
          !providerRaw ||
          !validProviders.has(providerRaw as Provider) ||
          !model ||
          !endpoint
        ) {
          skippedCount++;
          continue;
        }

        const existing = this.findCassette(cacheKey);
        const id =
          typeof rec.id === 'string' && rec.id.trim()
            ? rec.id.trim()
            : (existing?.id ?? `cas_${randomUUID().slice(0, 12)}`);

        const rawHeaders = rec.responseHeaders;
        const responseHeaders: Record<string, string> = {};
        if (rawHeaders && typeof rawHeaders === 'object' && !Array.isArray(rawHeaders)) {
          for (const [k, v] of Object.entries(rawHeaders as Record<string, unknown>)) {
            if (v !== undefined && v !== null) {
              responseHeaders[k] = String(v);
            }
          }
        }

        const httpStatus =
          typeof rec.httpStatus === 'number' && Number.isFinite(rec.httpStatus)
            ? Math.trunc(rec.httpStatus)
            : 200;
        const inputTokens =
          typeof rec.inputTokens === 'number' && Number.isFinite(rec.inputTokens)
            ? Math.max(0, Math.trunc(rec.inputTokens))
            : 0;
        const outputTokens =
          typeof rec.outputTokens === 'number' && Number.isFinite(rec.outputTokens)
            ? Math.max(0, Math.trunc(rec.outputTokens))
            : 0;
        const hitCount =
          typeof rec.hitCount === 'number' && Number.isFinite(rec.hitCount)
            ? Math.max(0, Math.trunc(rec.hitCount))
            : 0;
        const createdAt =
          typeof rec.createdAt === 'string' && rec.createdAt.trim()
            ? rec.createdAt.trim()
            : (existing?.createdAt ?? now);
        const lastUsedAt =
          typeof rec.lastUsedAt === 'string' && rec.lastUsedAt.trim()
            ? rec.lastUsedAt.trim()
            : now;

        this.upsertCassette({
          id,
          cacheKey,
          provider: providerRaw as Provider,
          model,
          endpoint,
          streamed: Boolean(rec.streamed),
          httpStatus,
          responseHeaders,
          responseBody: rec.responseBody !== undefined ? rec.responseBody : {},
          sseChunks: Array.isArray(rec.sseChunks) ? rec.sseChunks.map(String) : null,
          inputTokens,
          outputTokens,
          hitCount,
          createdAt,
          lastUsedAt,
        });
        importedCount++;
      }
      this.db.exec('COMMIT;');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // ignore rollback error
      }
      throw err;
    }

    return { importedCount, skippedCount };
  }

  // --- Eval Suites & Runs ---

  upsertEvalSuite(suite: EvalSuite): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO eval_suites (
          id, name, description, created_at, updated_at, cases_json
        ) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        suite.id,
        suite.name,
        suite.description,
        suite.createdAt,
        suite.updatedAt,
        JSON.stringify(suite.cases),
      );
  }

  getEvalSuite(id: string): EvalSuite | null {
    const row = this.db.prepare('SELECT * FROM eval_suites WHERE id = ?').get(id);
    if (!row) return null;
    return {
      id: String(row.id),
      name: String(row.name),
      description: String(row.description ?? ''),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      cases: safeJson(row.cases_json, []),
    };
  }

  listEvalSuites(): EvalSuite[] {
    const rows = this.db
      .prepare('SELECT * FROM eval_suites ORDER BY updated_at DESC')
      .all();
    return rows.map((row) => ({
      id: String(row.id),
      name: String(row.name),
      description: String(row.description ?? ''),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      cases: safeJson(row.cases_json, []),
    }));
  }

  deleteEvalSuite(id: string): boolean {
    const existing = this.db.prepare('SELECT id FROM eval_suites WHERE id = ?').get(id);
    if (!existing) return false;
    this.db.prepare('DELETE FROM eval_suites WHERE id = ?').run(id);
    return true;
  }

  insertEvalRun(run: EvalRunResult): void {
    this.db
      .prepare(
        `INSERT INTO eval_runs (
          id, suite_id, suite_name, started_at, completed_at,
          total_cases, passed_cases, failed_cases, pass_rate_pct,
          total_cost_usd, case_results_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        run.id,
        run.suiteId,
        run.suiteName,
        run.startedAt,
        run.completedAt,
        run.totalCases,
        run.passedCases,
        run.failedCases,
        run.passRatePct,
        run.totalCostUsd,
        JSON.stringify(run.caseResults),
      );
  }

  listEvalRuns(limit = 30): EvalRunResult[] {
    const rows = this.db
      .prepare('SELECT * FROM eval_runs ORDER BY started_at DESC LIMIT ?')
      .all(limit);
    return rows.map((row) => ({
      id: String(row.id),
      suiteId: String(row.suite_id),
      suiteName: String(row.suite_name),
      startedAt: String(row.started_at),
      completedAt: String(row.completed_at),
      totalCases: Number(row.total_cases),
      passedCases: Number(row.passed_cases),
      failedCases: Number(row.failed_cases),
      passRatePct: Number(row.pass_rate_pct),
      totalCostUsd: Number(row.total_cost_usd),
      caseResults: safeJson(row.case_results_json, []),
    }));
  }

  // --- Alerts ---

  insertAlert(alert: GuardrailAlert): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO alerts (
          id, severity, rule, title, message, session_id, trace_id,
          metric_value, threshold, acknowledged, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        alert.id,
        alert.severity,
        alert.rule,
        alert.title,
        alert.message,
        alert.sessionId,
        alert.traceId,
        alert.metricValue,
        alert.threshold,
        alert.acknowledged ? 1 : 0,
        alert.createdAt,
      );
  }

  listAlerts(unacknowledgedOnly = false, limit = 100): GuardrailAlert[] {
    const where = unacknowledgedOnly ? 'WHERE acknowledged = 0' : '';
    const rows = this.db
      .prepare(`SELECT * FROM alerts ${where} ORDER BY created_at DESC LIMIT ?`)
      .all(limit);
    return rows.map((row) => ({
      id: String(row.id),
      severity: String(row.severity) as DiagnosticSeverity,
      rule: String(row.rule) as GuardrailRule,
      title: String(row.title),
      message: String(row.message),
      sessionId: row.session_id ? String(row.session_id) : null,
      traceId: row.trace_id ? String(row.trace_id) : null,
      metricValue: Number(row.metric_value ?? 0),
      threshold: Number(row.threshold ?? 0),
      acknowledged: Boolean(row.acknowledged),
      createdAt: String(row.created_at),
    }));
  }

  acknowledgeAlert(id: string): boolean {
    const existing = this.db.prepare('SELECT id FROM alerts WHERE id = ?').get(id);
    if (!existing) return false;
    this.db.prepare('UPDATE alerts SET acknowledged = 1 WHERE id = ?').run(id);
    return true;
  }

  acknowledgeAllAlerts(): void {
    this.db.exec('UPDATE alerts SET acknowledged = 1;');
  }

  clearAlerts(): void {
    this.db.exec('DELETE FROM alerts;');
  }

  // --- Prompt Library ---

  listPrompts(): PromptTemplate[] {
    const rows = this.db
      .prepare('SELECT * FROM prompts ORDER BY updated_at DESC')
      .all();
    return rows.map((r) => this.mapRowToPrompt(r));
  }

  getPrompt(id: string): PromptTemplate | null {
    const row = this.db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
    return row ? this.mapRowToPrompt(row) : null;
  }

  upsertPrompt(prompt: PromptTemplate): PromptTemplate {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO prompts (
          id, name, description, tags_json, current_version, versions_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        prompt.id,
        prompt.name,
        prompt.description,
        JSON.stringify(prompt.tags),
        prompt.currentVersion,
        JSON.stringify(prompt.versions),
        prompt.createdAt,
        prompt.updatedAt,
      );
    return this.getPrompt(prompt.id)!;
  }

  addPromptVersion(
    id: string,
    versionInput: {
      content: string;
      model?: string;
      temperature?: number | null;
      commitMessage?: string;
    },
  ): PromptTemplate | null {
    const existing = this.getPrompt(id);
    if (!existing) return null;

    const latest = existing.versions[existing.versions.length - 1];
    const nextVersionNumber = existing.currentVersion + 1;
    const now = new Date().toISOString();
    const newVersion: PromptVersion = {
      version: nextVersionNumber,
      content: versionInput.content,
      model: versionInput.model ?? latest?.model ?? 'gpt-4.1',
      temperature:
        versionInput.temperature !== undefined
          ? versionInput.temperature
          : (latest?.temperature ?? 0.2),
      commitMessage: versionInput.commitMessage || `Update to v${nextVersionNumber}`,
      createdAt: now,
    };

    const updated: PromptTemplate = {
      ...existing,
      currentVersion: nextVersionNumber,
      updatedAt: now,
      versions: [...existing.versions, newVersion],
    };
    return this.upsertPrompt(updated);
  }

  createPrompt(input: {
    name: string;
    description?: string;
    tags?: string[];
    content: string;
    model?: string;
    temperature?: number | null;
    commitMessage?: string;
  }): PromptTemplate {
    const now = new Date().toISOString();
    const prompt: PromptTemplate = {
      id: `pmt_${randomUUID().slice(0, 10)}`,
      name: input.name,
      description: input.description ?? '',
      tags: input.tags ?? [],
      currentVersion: 1,
      createdAt: now,
      updatedAt: now,
      versions: [
        {
          version: 1,
          content: input.content,
          model: input.model ?? 'gpt-4.1',
          temperature: input.temperature ?? 0.2,
          commitMessage: input.commitMessage || 'Initial version',
          createdAt: now,
        },
      ],
    };
    return this.upsertPrompt(prompt);
  }

  deletePrompt(id: string): boolean {
    const existing = this.db.prepare('SELECT id FROM prompts WHERE id = ?').get(id);
    if (!existing) return false;
    this.db.prepare('DELETE FROM prompts WHERE id = ?').run(id);
    return true;
  }

  seedDemoData(data: {
    traces: TraceRecord[];
    cassettes: CassetteRecord[];
    suites: EvalSuite[];
    alerts?: GuardrailAlert[];
    prompts?: PromptTemplate[];
  }): void {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      for (const trace of data.traces) {
        this.insertTrace(trace);
      }
      for (const cassette of data.cassettes) {
        this.upsertCassette(cassette);
      }
      for (const suite of data.suites) {
        this.upsertEvalSuite(suite);
      }
      for (const alert of data.alerts ?? []) {
        this.insertAlert(alert);
      }
      for (const prompt of data.prompts ?? []) {
        this.upsertPrompt(prompt);
      }
      this.db.exec('COMMIT;');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  // --- Mappers ---

  private mapRowToTrace(row: Record<string, unknown>): TraceRecord {
    return {
      id: String(row.id),
      sessionId: String(row.session_id),
      parentTraceId: row.parent_trace_id ? String(row.parent_trace_id) : null,
      agentName: String(row.agent_name),
      provider: String(row.provider) as Provider,
      model: String(row.model),
      endpoint: String(row.endpoint),
      method: String(row.method),
      status: String(row.status) as TraceStatus,
      httpStatus: Number(row.http_status),
      streamed: Boolean(row.streamed),
      cacheHit: Boolean(row.cache_hit),
      chaosInjected: Boolean(row.chaos_injected),
      startedAt: String(row.started_at),
      completedAt: String(row.completed_at),
      durationMs: Number(row.duration_ms),
      ttftMs: row.ttft_ms === null || row.ttft_ms === undefined ? null : Number(row.ttft_ms),
      tps: row.tps === null || row.tps === undefined ? null : Number(row.tps),
      inputTokens: Number(row.input_tokens),
      outputTokens: Number(row.output_tokens),
      cachedTokens: Number(row.cached_tokens),
      cacheCreationTokens: Number(row.cache_creation_tokens ?? 0),
      totalTokens: Number(row.total_tokens),
      costUsd: Number(row.cost_usd),
      temperature:
        row.temperature === null || row.temperature === undefined
          ? null
          : Number(row.temperature),
      systemPrompt: String(row.system_prompt ?? ''),
      messages: safeJson(row.messages_json, []),
      tools: safeJson(row.tools_json, []),
      outputText: String(row.output_text ?? ''),
      outputThinking: String(row.output_thinking ?? ''),
      outputToolCalls: safeJson(row.output_tool_calls_json, []),
      contextBreakdown: safeJson(row.context_breakdown_json, {
        systemTokens: 0,
        toolSchemaTokens: 0,
        historyTokens: 0,
        toolOutputTokens: 0,
        currentUserTokens: 0,
        totalInputTokens: 0,
        contextLimit: 128000,
        utilizationPct: 0,
      }),
      warnings: safeJson(row.warnings_json, []),
      redactionCount: Number(row.redaction_count ?? 0),
      redactedCategories: safeJson(row.redacted_categories_json, []),
      tags: safeJson(row.tags_json, []),
      starred: Boolean(row.starred),
      notes: String(row.notes ?? ''),
      requestHeaders: safeJson(row.request_headers_json, {}),
      requestBody: safeJson(row.request_body_json, {}),
      responseBody: safeJson(row.response_body_json, {}),
      errorMessage: row.error_message ? String(row.error_message) : null,
    };
  }

  private mapRowToCassette(row: Record<string, unknown>): CassetteRecord {
    return {
      id: String(row.id),
      cacheKey: String(row.cache_key),
      provider: String(row.provider) as Provider,
      model: String(row.model),
      endpoint: String(row.endpoint),
      streamed: Boolean(row.streamed),
      httpStatus: Number(row.http_status),
      responseHeaders: safeJson(row.response_headers_json, {}),
      responseBody: safeJson(row.response_body_json, {}),
      sseChunks: row.sse_chunks_json ? safeJson(row.sse_chunks_json, null) : null,
      inputTokens: Number(row.input_tokens),
      outputTokens: Number(row.output_tokens),
      hitCount: Number(row.hit_count),
      createdAt: String(row.created_at),
      lastUsedAt: String(row.last_used_at),
    };
  }

  public toTraceSummary(trace: TraceRecord): TraceSummary {
    const severities: DiagnosticSeverity[] = trace.warnings.map((w) => w.severity);
    const highestSeverity: DiagnosticSeverity | null = severities.includes('critical')
      ? 'critical'
      : severities.includes('warn')
        ? 'warn'
        : severities.includes('info')
          ? 'info'
          : null;

    return {
      id: trace.id,
      sessionId: trace.sessionId,
      parentTraceId: trace.parentTraceId,
      agentName: trace.agentName,
      provider: trace.provider,
      model: trace.model,
      endpoint: trace.endpoint,
      status: trace.status,
      httpStatus: trace.httpStatus,
      streamed: trace.streamed,
      cacheHit: trace.cacheHit,
      chaosInjected: trace.chaosInjected,
      startedAt: trace.startedAt,
      durationMs: trace.durationMs,
      ttftMs: trace.ttftMs,
      tps: trace.tps,
      inputTokens: trace.inputTokens,
      outputTokens: trace.outputTokens,
      totalTokens: trace.totalTokens,
      costUsd: trace.costUsd,
      warningCount: trace.warnings.length,
      highestSeverity,
      redactionCount: trace.redactionCount,
      tags: trace.tags,
      starred: trace.starred,
      previewInput: this.extractInputPreview(trace),
      previewOutput: (
        trace.outputText ||
        (trace.outputToolCalls.length > 0
          ? `[tool_call] ${trace.outputToolCalls.map((tc) => tc.name).join(', ')}`
          : trace.errorMessage || '')
      ).slice(0, 120),
    };
  }

  private mapSummaryRow(row: Record<string, unknown>): TraceSummary {
    const warnings = safeJson<Array<{ severity: DiagnosticSeverity }>>(row.warnings_json, []);
    const severities = warnings.map((w) => w.severity);
    const highestSeverity: DiagnosticSeverity | null = severities.includes('critical')
      ? 'critical'
      : severities.includes('warn')
        ? 'warn'
        : severities.includes('info')
          ? 'info'
          : null;

    const messages = safeJson<Array<{ role: string; content: string }>>(row.messages_json, []);
    const systemPrompt = String(row.system_prompt ?? '');
    const endpoint = String(row.endpoint);
    let previewInput = (systemPrompt || endpoint).slice(0, 120);
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m && m.role === 'user' && typeof m.content === 'string' && m.content.trim()) {
        previewInput = m.content.trim().slice(0, 120);
        break;
      }
    }

    const outputText = String(row.output_text ?? '');
    const outputToolCalls = safeJson<Array<{ name: string }>>(row.output_tool_calls_json, []);
    const errorMessage = row.error_message ? String(row.error_message) : '';
    const previewOutput = (
      outputText ||
      (outputToolCalls.length > 0
        ? `[tool_call] ${outputToolCalls.map((tc) => tc.name).join(', ')}`
        : errorMessage)
    ).slice(0, 120);

    return {
      id: String(row.id),
      sessionId: String(row.session_id),
      parentTraceId: row.parent_trace_id ? String(row.parent_trace_id) : null,
      agentName: String(row.agent_name),
      provider: String(row.provider) as Provider,
      model: String(row.model),
      endpoint,
      status: String(row.status) as TraceStatus,
      httpStatus: Number(row.http_status),
      streamed: Boolean(row.streamed),
      cacheHit: Boolean(row.cache_hit),
      chaosInjected: Boolean(row.chaos_injected),
      startedAt: String(row.started_at),
      durationMs: Number(row.duration_ms),
      ttftMs: row.ttft_ms === null || row.ttft_ms === undefined ? null : Number(row.ttft_ms),
      tps: row.tps === null || row.tps === undefined ? null : Number(row.tps),
      inputTokens: Number(row.input_tokens),
      outputTokens: Number(row.output_tokens),
      totalTokens: Number(row.total_tokens),
      costUsd: Number(row.cost_usd),
      warningCount: warnings.length,
      highestSeverity,
      redactionCount: Number(row.redaction_count ?? 0),
      tags: safeJson(row.tags_json, []),
      starred: Boolean(row.starred),
      previewInput,
      previewOutput,
    };
  }

  private mapRowToPrompt(row: Record<string, unknown>): PromptTemplate {
    return {
      id: String(row.id),
      name: String(row.name),
      description: String(row.description ?? ''),
      tags: safeJson(row.tags_json, []),
      currentVersion: Number(row.current_version ?? 1),
      versions: safeJson(row.versions_json, []),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  private extractInputPreview(trace: TraceRecord): string {
    for (let i = trace.messages.length - 1; i >= 0; i--) {
      const m = trace.messages[i];
      if (m && m.role === 'user' && m.content.trim()) {
        return m.content.trim().slice(0, 120);
      }
    }
    return (trace.systemPrompt || trace.endpoint).slice(0, 120);
  }
}

function buildSafeFtsQuery(raw: string): string {
  // Strip NUL bytes & control chars; replace FTS5 syntax punctuation with spaces so
  // tokens like `routed:alias` or `error(500)` split cleanly instead of concatenating.
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/["'*()[\]{}:^~]/g, ' ');
  const tokens = cleaned
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
  if (tokens.length === 0) return '';
  return tokens.map((t) => `"${t}"*`).join(' ');
}

function percentile(sortedAsc: number[], p: number): number {
  if (sortedAsc.length === 0) return 0;
  const idx = Math.min(
    sortedAsc.length - 1,
    Math.max(0, Math.ceil(sortedAsc.length * p) - 1),
  );
  return sortedAsc[idx] ?? 0;
}
