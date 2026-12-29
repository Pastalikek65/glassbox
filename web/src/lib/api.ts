import type {
  AnalyticsSummary,
  BreakpointResolution,
  CassetteRecord,
  CustomModelPricing,
  DbHealthStats,
  DiffLine,
  EvalMatrixResult,
  EvalMatrixTarget,
  EvalRunResult,
  EvalSuite,
  GlassboxSettings,
  GuardrailAlert,
  NormalizedMessage,
  PendingBreakpoint,
  PromptTemplate,
  Provider,
  ReplayDiffResult,
  RetentionConfig,
  SessionSummary,
  SessionWaterfall,
  TraceRecord,
  TraceSummary,
} from './types';

export interface FilterSummary {
  spend: number;
  tokens: number;
  latency: number;
  errors: number;
  failedSpend: number;
}

const AUTH_TOKEN_KEY = 'glassbox_auth_token';

export function getStoredAuthToken(): string {
  try {
    return window.localStorage.getItem(AUTH_TOKEN_KEY) || '';
  } catch {
    return '';
  }
}

export function setStoredAuthToken(token: string): void {
  try {
    if (token.trim()) {
      window.localStorage.setItem(AUTH_TOKEN_KEY, token.trim());
    } else {
      window.localStorage.removeItem(AUTH_TOKEN_KEY);
    }
  } catch {
    // ignore storage errors
  }
}

export function buildAuthorizedUrl(pathWithQuery: string): string {
  const token = getStoredAuthToken();
  if (!token) return pathWithQuery;
  const sep = pathWithQuery.includes('?') ? '&' : '?';
  return `${pathWithQuery}${sep}token=${encodeURIComponent(token)}`;
}

export async function downloadAuthorizedFile(
  pathWithQuery: string,
  fallbackFilename: string,
): Promise<void> {
  const token = getStoredAuthToken();
  const headers: Record<string, string> = {};
  if (token) {
    headers.authorization = `Bearer ${token}`;
  }
  const res = await fetch(pathWithQuery, { headers });
  if (res.status === 401) {
    const errBody = await res.json().catch(() => ({}));
    throw new UnauthorizedError((errBody as { error?: string }).error || 'Unauthorized');
  }
  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    throw new Error((errBody as { error?: string }).error || `Export failed (${res.status})`);
  }

  const disposition = res.headers.get('content-disposition') || '';
  const filenameMatch = disposition.match(/filename="?([^";\n]+)"?/i);
  const filename = filenameMatch?.[1]?.trim() || fallbackFilename;

  const blob = await res.blob();
  const objectUrl = URL.createObjectURL(blob);
  try {
    const a = document.createElement('a');
    a.href = objectUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
  }
}

export class UnauthorizedError extends Error {
  constructor(message = 'Authentication token required') {
    super(message);
    this.name = 'UnauthorizedError';
  }
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const token = getStoredAuthToken();
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    ...((init?.headers as Record<string, string> | undefined) ?? {}),
  };
  if (token) {
    headers.authorization = `Bearer ${token}`;
  }
  const res = await fetch(url, {
    ...init,
    headers,
  });
  if (res.status === 401) {
    const errBody = await res.json().catch(() => ({}));
    throw new UnauthorizedError((errBody as { error?: string }).error || 'Unauthorized');
  }
  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    throw new Error((errBody as { error?: string }).error || `Request failed (${res.status})`);
  }
  return res.json() as Promise<T>;
}

export const api = {
  getHealth: () =>
    request<{
      ok: boolean;
      version: string;
      proxyMode: string;
      totalTraces: number;
      authRequired: boolean;
      fts5Enabled: boolean;
      pendingBreakpoints: number;
    }>('/api/health'),

  getTraces: (
    params: Record<string, string | number | boolean | undefined> = {},
    signal?: AbortSignal,
  ) => {
    const sp = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== '' && v !== 'all' && v !== false) {
        sp.set(k, String(v));
      }
    }
    const qs = sp.toString();
    return request<{ items: TraceSummary[]; total: number; limit: number; offset: number; summary?: FilterSummary }>(
      `/api/traces${qs ? `?${qs}` : ''}`,
      signal ? { signal } : undefined,
    );
  },

  getTrace: (id: string) => request<TraceRecord>(`/api/traces/${encodeURIComponent(id)}`),
  updateTraceMeta: (
    id: string,
    patch: { starred?: boolean; notes?: string; tags?: string[] },
  ) =>
    request<TraceRecord>(`/api/traces/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  deleteTrace: (id: string) => request<{ ok: boolean }>(`/api/traces/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  clearTraces: () => request<{ ok: boolean }>('/api/traces', { method: 'DELETE' }),

  compareTraces: (baseId: string, compareId: string) =>
    request<ReplayDiffResult>(
      `/api/diff?baseId=${encodeURIComponent(baseId)}&compareId=${encodeURIComponent(compareId)}`,
    ),

  getAlerts: (unacknowledgedOnly = false) =>
    request<{ alerts: GuardrailAlert[]; unreadCount: number }>(
      `/api/alerts${unacknowledgedOnly ? '?unacknowledgedOnly=true' : ''}`,
    ),
  acknowledgeAlert: (id: string) =>
    request<{ ok: boolean }>(`/api/alerts/${encodeURIComponent(id)}/ack`, {
      method: 'POST',
      body: '{}',
    }),
  acknowledgeAllAlerts: () =>
    request<{ ok: boolean }>('/api/alerts/ack-all', { method: 'POST', body: '{}' }),
  clearAlerts: () => request<{ ok: boolean }>('/api/alerts', { method: 'DELETE' }),
  testWebhook: (webhookUrl: string) =>
    request<{ ok: boolean; status?: number; error?: string }>(
      '/api/guardrails/test-webhook',
      {
        method: 'POST',
        body: JSON.stringify({ webhookUrl }),
      },
    ),

  getPrompts: () => request<{ prompts: PromptTemplate[] }>('/api/prompts'),
  createPrompt: (payload: {
    name: string;
    description?: string;
    tags?: string[];
    content: string;
    model?: string;
    temperature?: number | null;
    commitMessage?: string;
  }) =>
    request<PromptTemplate>('/api/prompts', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  addPromptVersion: (
    id: string,
    payload: {
      content: string;
      model?: string;
      temperature?: number | null;
      commitMessage?: string;
    },
  ) =>
    request<PromptTemplate>(`/api/prompts/${encodeURIComponent(id)}/versions`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  deletePrompt: (id: string) =>
    request<{ ok: boolean }>(`/api/prompts/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  getPromptDiff: (id: string, from: number, to: number) =>
    request<{
      promptId: string;
      fromVersion: number;
      toVersion: number;
      lines: DiffLine[];
      addedLines: number;
      removedLines: number;
      unchangedLines: number;
      similarityPct: number;
    }>(`/api/prompts/${encodeURIComponent(id)}/diff?from=${from}&to=${to}`),

  getSessions: () => request<{ sessions: SessionSummary[] }>('/api/sessions'),
  getSessionWaterfall: (id: string) =>
    request<SessionWaterfall>(`/api/sessions/${encodeURIComponent(id)}`),

  getAnalytics: (period?: Record<string, string>, signal?: AbortSignal) =>
    request<AnalyticsSummary>('/api/analytics' + (period ? '?' + new URLSearchParams(period) : ''), { signal }),

  replayTrace: (payload: {
    sourceTraceId: string;
    model?: string;
    temperature?: number | null;
    systemPrompt?: string;
    messages?: NormalizedMessage[];
    simulate?: boolean;
  }) =>
    request<ReplayDiffResult>('/api/replay', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  getCassettes: () => request<{ cassettes: CassetteRecord[] }>('/api/cassettes'),
  importCassettes: (payload: { cassettes: CassetteRecord[] } | CassetteRecord[]) =>
    request<{ ok: boolean; importedCount: number; skippedCount: number }>(
      '/api/cassettes/import',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    ),
  deleteCassette: (id: string) =>
    request<{ ok: boolean }>(`/api/cassettes/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  clearCassettes: () => request<{ ok: boolean }>('/api/cassettes', { method: 'DELETE' }),

  getEvalSuites: () => request<{ suites: EvalSuite[] }>('/api/evals/suites'),
  saveEvalSuite: (suite: Partial<EvalSuite>) =>
    request<EvalSuite>('/api/evals/suites', {
      method: 'POST',
      body: JSON.stringify(suite),
    }),
  deleteEvalSuite: (id: string) =>
    request<{ ok: boolean }>(`/api/evals/suites/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  runEvalSuite: (id: string) =>
    request<EvalRunResult>(`/api/evals/suites/${encodeURIComponent(id)}/run`, {
      method: 'POST',
      body: '{}',
    }),
  getEvalRuns: () => request<{ runs: EvalRunResult[] }>('/api/evals/runs'),
  runEvalMatrix: (payload: {
    suiteId: string;
    targets: EvalMatrixTarget[];
    simulate?: boolean;
  }) =>
    request<EvalMatrixResult>('/api/evals/matrix', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  getPendingBreakpoints: () =>
    request<{ pending: PendingBreakpoint[] }>('/api/breakpoints/pending'),
  resolveBreakpoint: (id: string, resolution: BreakpointResolution) =>
    request<{ ok: boolean; id: string; action: string }>(
      `/api/breakpoints/pending/${encodeURIComponent(id)}/resolve`,
      {
        method: 'POST',
        body: JSON.stringify(resolution),
      },
    ),

  getDbHealth: () => request<DbHealthStats>('/api/db/health'),
  pruneDb: (override?: Partial<RetentionConfig>) =>
    request<{ ok: boolean; deletedCount: number; remainingCount: number; health: DbHealthStats }>(
      '/api/db/prune',
      {
        method: 'POST',
        body: JSON.stringify(override ?? {}),
      },
    ),
  vacuumDb: () =>
    request<{ ok: boolean; beforeBytes: number; afterBytes: number; health: DbHealthStats }>(
      '/api/db/vacuum',
      {
        method: 'POST',
        body: '{}',
      },
    ),
  getPricingCatalog: () =>
    request<{
      catalog: Record<
        string,
        {
          provider: Provider;
          inputPer1M: number;
          outputPer1M: number;
          cachedInputPer1M: number;
          contextLimit: number;
        }
      >;
      customPricing: Record<string, CustomModelPricing>;
    }>('/api/pricing'),

  getSettings: () => request<GlassboxSettings>('/api/settings'),
  updateSettings: (patch: Partial<GlassboxSettings>) =>
    request<GlassboxSettings>('/api/settings', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  testRedaction: (text: string) =>
    request<{ redacted: string; redactionCount: number; categories: string[] }>(
      '/api/redact/test',
      {
        method: 'POST',
        body: JSON.stringify({ text }),
      },
    ),

  seedDemo: () =>
    request<{ ok: boolean; tracesSeeded: number }>('/api/seed', {
      method: 'POST',
      body: '{}',
    }),
};

export function formatUsd(amount: number): string {
  if (!Number.isFinite(amount) || amount === 0) return '$0.00';
  const sign = amount < 0 ? '-' : '';
  const abs = Math.abs(amount);
  if (abs < 0.0001) return `${sign}$${abs.toFixed(6)}`;
  if (abs < 0.01) return `${sign}$${abs.toFixed(5)}`;
  return `${sign}$${abs.toFixed(4)}`;
}

export function formatTokens(n: number): string {
  if (!Number.isFinite(n)) return '0';
  const sign = n < 0 ? '-' : '';
  const abs = Math.abs(n);
  if (abs >= 1_000_000) return `${sign}${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${sign}${(abs / 1_000).toFixed(1)}k`;
  return `${sign}${abs}`;
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms)) return '0ms';
  const sign = ms < 0 ? '-' : '';
  const abs = Math.abs(ms);
  if (abs >= 1000) return `${sign}${(abs / 1000).toFixed(2)}s`;
  return `${sign}${abs}ms`;
}

export function formatRelativeTime(iso: string): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return new Date(iso).toLocaleDateString();
}
