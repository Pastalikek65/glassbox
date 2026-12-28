import { allTime, bounds, type Period } from './lib/period';
import type { FilterSummary } from './lib/api';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, KeyRound, Lock, RefreshCw } from 'lucide-react';
import { Dashboard } from './components/Dashboard';
import { AnalyticsView } from './components/AnalyticsView';
import { BreakpointInterceptModal } from './components/BreakpointInterceptModal';
import { BreakpointsView } from './components/BreakpointsView';
import { ChaosCassettesView } from './components/ChaosCassettesView';
import { CommandPalette } from './components/CommandPalette';
import { CompareView } from './components/CompareView';
import { EvalsView } from './components/EvalsView';
import { GatewayRoutingView } from './components/GatewayRoutingView';
import { GuardrailsView } from './components/GuardrailsView';
import { Layout, type NavTab } from './components/Layout';
import { PromptsView } from './components/PromptsView';
import { ReplayView } from './components/ReplayView';
import { SessionsView } from './components/SessionsView';
import { SettingsModal } from './components/SettingsModal';
import { ToastStack, type ToastItem } from './components/ToastStack';
import {
  TracesView,
  type SortColumn,
  type SortDirection,
} from './components/TracesView';
import {
  api,
  buildAuthorizedUrl,
  getStoredAuthToken,
  setStoredAuthToken,
  UnauthorizedError,
} from './lib/api';
import type {
  AnalyticsSummary,
  GlassboxSettings,
  GuardrailAlert,
  LiveStreamingTrace,
  PendingBreakpoint,
  Provider,
  SessionSummary,
  TraceStatus,
  TraceSummary,
} from './lib/types';

type TrackedLiveStream = LiveStreamingTrace & { _lastSeenMs: number };

const LIVE_STREAM_TTL_MS = 60_000;
const SEARCH_DEBOUNCE_MS = 250;
const SSE_REFRESH_COALESCE_MS = 400;

export function App() {
  const [activeTab, setActiveTab] = useState<NavTab>(() =>
    new URLSearchParams(window.location.hash.slice(1)).get('trace') ? 'traces' : 'dashboard',
  );
  const [traces, setTraces] = useState<TraceSummary[]>([]);
  const [recentTraces, setRecentTraces] = useState<TraceSummary[]>([]);
  const [totalTraces, setTotalTraces] = useState(0);
  const [loadingTraces, setLoadingTraces] = useState(true);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [analytics, setAnalytics] = useState<AnalyticsSummary | null>(null);
  const [settings, setSettings] = useState<GlassboxSettings | null>(null);
  const [metaLoading, setMetaLoading] = useState(true);
  const [metaError, setMetaError] = useState<string | null>(null);
  const [serverVersion, setServerVersion] = useState<string>('1.0.0');
  const [alerts, setAlerts] = useState<GuardrailAlert[]>([]);
  const [unreadAlertsCount, setUnreadAlertsCount] = useState(0);
  const [pendingBreakpoints, setPendingBreakpoints] = useState<PendingBreakpoint[]>([]);
  const [liveStreams, setLiveStreams] = useState<TrackedLiveStream[]>([]);
  const [fts5Enabled, setFts5Enabled] = useState(false);

  const [sseConnected, setSseConnected] = useState(false);
  const [seeding, setSeeding] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [toasts, setToasts] = useState<ToastItem[]>([]);

  // Auth gate state (when server started with --auth-token)
  const [authLocked, setAuthLocked] = useState(false);
  const [authDraft, setAuthDraft] = useState(getStoredAuthToken());
  const [authError, setAuthError] = useState<string | null>(null);
  const [unlockingAuth, setUnlockingAuth] = useState(false);
  const [authVersion, setAuthVersion] = useState(0);

  const [period, setPeriod] = useState<Period>(allTime);
  const [summary, setSummary] = useState<FilterSummary>();
  const onPeriod = (value: Period) => { setPeriod(value); setPageOffset(0); };

  // Filters, Pagination & Sorting
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [providerFilter, setProviderFilter] = useState<Provider | 'all'>('all');
  const [statusFilter, setStatusFilter] = useState<TraceStatus | 'all'>('all');
  const [warningsOnly, setWarningsOnly] = useState(false);
  const [starredOnly, setStarredOnly] = useState(false);
  const [pageSize, setPageSize] = useState(50);
  const [pageOffset, setPageOffset] = useState(0);
  const [sortBy, setSortBy] = useState<SortColumn>('started_at');
  const [sortDir, setSortDir] = useState<SortDirection>('desc');

  // Cross-view navigation selections
  const [replayTraceId, setReplayTraceId] = useState<string | null>(null);
  const [focusedSessionId, setFocusedSessionId] = useState<string | null>(null);
  const [compareLeftId, setCompareLeftId] = useState<string | null>(null);
  const [compareRightId, setCompareRightId] = useState<string | null>(null);

  const tracesAbortRef = useRef<AbortController | null>(null);
  const lastErrorToastRef = useRef<{ msg: string; at: number }>({ msg: '', at: 0 });
  const sseRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingSseFullMetaRef = useRef(false);

  const notify = useCallback(
    (tone: ToastItem['tone'], title: string, detail?: string) => {
      const id = `toast_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      setToasts((prev) => [...prev.slice(-3), { id, tone, title, detail }]);
      setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, 3600);
    },
    [],
  );

  const notifyErrorOnce = useCallback(
    (title: string, err: unknown) => {
      const detail = err instanceof Error ? err.message : String(err);
      const key = `${title}:${detail}`;
      const now = Date.now();
      if (lastErrorToastRef.current.msg === key && now - lastErrorToastRef.current.at < 5000) {
        return;
      }
      lastErrorToastRef.current = { msg: key, at: now };
      notify('error', title, detail);
    },
    [notify],
  );

  // Debounce search input before querying SQLite FTS5
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearch(search);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [search]);

  // Reset pagination to page 1 when search/filters change
  const handleSearchChange = (v: string) => {
    setSearch(v);
    setPageOffset(0);
  };
  const handleProviderChange = (v: Provider | 'all') => {
    setProviderFilter(v);
    setPageOffset(0);
  };
  const handleStatusChange = (v: TraceStatus | 'all') => {
    setStatusFilter(v);
    setPageOffset(0);
  };
  const handleWarningsOnlyChange = (v: boolean) => {
    setWarningsOnly(v);
    setPageOffset(0);
  };
  const handleStarredOnlyChange = (v: boolean) => {
    setStarredOnly(v);
    setPageOffset(0);
  };
  const handlePageSizeChange = (nextSize: number) => {
    setPageSize(nextSize);
    setPageOffset(0);
  };
  const handleClearFilters = () => {
    setPeriod(allTime);
    setSearch('');
    setDebouncedSearch('');
    setProviderFilter('all');
    setStatusFilter('all');
    setWarningsOnly(false);
    setStarredOnly(false);
    setPageOffset(0);
  };
  const handleSortChange = (col: SortColumn) => {
    if (col === sortBy) {
      setSortDir((prev) => (prev === 'desc' ? 'asc' : 'desc'));
    } else {
      setSortBy(col);
      setSortDir('desc');
    }
    setPageOffset(0);
  };

  const fetchTraces = useCallback(
    async (opts?: { silent?: boolean }) => {
      tracesAbortRef.current?.abort();
      const controller = new AbortController();
      tracesAbortRef.current = controller;

      if (!opts?.silent) {
        setLoadingTraces(true);
      }
      try {
        const res = await api.getTraces(
          {
            ...bounds(period),
            summary: true,
            q: debouncedSearch || undefined,
            provider: providerFilter,
            status: statusFilter,
            hasWarnings: warningsOnly,
            starredOnly,
            sortBy,
            sortDir,
            limit: pageSize,
            offset: pageOffset,
          },
          controller.signal,
        );
        if (controller.signal.aborted) return;
        if (res.total > 0 && pageOffset >= res.total) {
          const clampedOffset = Math.max(0, Math.floor((res.total - 1) / pageSize) * pageSize);
          setPageOffset(clampedOffset);
        }
        setSummary(res.summary);
        setTraces(res.items);
        setTotalTraces(res.total);
        // Reuse unfiltered first-page items for the cross-view trace pool when no filter is active
        const isUnfiltered =
          !period.start &&
          !debouncedSearch &&
          providerFilter === 'all' &&
          statusFilter === 'all' &&
          !warningsOnly &&
          !starredOnly &&
          pageOffset === 0 &&
          sortBy === 'started_at' &&
          sortDir === 'desc';
        if (isUnfiltered) {
          setRecentTraces(res.items);
        }
        setAuthLocked(false);
      } catch (err) {
        if ((err as Error)?.name === 'AbortError') return;
        if (err instanceof UnauthorizedError) {
          setAuthLocked(true);
        } else {
          notifyErrorOnce('Failed to load traces', err);
        }
      } finally {
        if (tracesAbortRef.current === controller) {
          setLoadingTraces(false);
        }
      }
    },
    [
      period,
      debouncedSearch,
      providerFilter,
      statusFilter,
      warningsOnly,
      starredOnly,
      sortBy,
      sortDir,
      pageSize,
      pageOffset,
      authVersion,
      notifyErrorOnce,
    ],
  );

  const fetchRecentPool = useCallback(async () => {
    try {
      const res = await api.getTraces({ limit: 100, offset: 0, sortBy: 'started_at', sortDir: 'desc' });
      setRecentTraces(res.items);
    } catch (err) {
      if (err instanceof UnauthorizedError) {
        setAuthLocked(true);
      }
    }
  }, [authVersion]);

  const fetchPendingBreakpoints = useCallback(async () => {
    try {
      const res = await api.getPendingBreakpoints();
      setPendingBreakpoints(res.pending);
    } catch (err) {
      if (err instanceof UnauthorizedError) {
        setAuthLocked(true);
      }
    }
  }, [authVersion]);

  const fetchActivityMeta = useCallback(async () => {
    try {
      const [sessRes, analRes, alertRes, bpRes] = await Promise.all([
        api.getSessions(),
        api.getAnalytics(),
        api.getAlerts(),
        api.getPendingBreakpoints(),
      ]);
      setSessions(sessRes.sessions);
      setAnalytics(analRes);
      setAlerts(alertRes.alerts);
      setUnreadAlertsCount(alertRes.unreadCount);
      setPendingBreakpoints(bpRes.pending);
      setMetaError(null);
      setAuthLocked(false);
    } catch (err) {
      if (err instanceof UnauthorizedError) {
        setAuthLocked(true);
      } else {
        notifyErrorOnce('Failed to refresh telemetry', err);
      }
    }
  }, [authVersion, notifyErrorOnce]);

  const fetchMeta = useCallback(async () => {
    setMetaLoading(true);
    try {
      const [health, sessRes, analRes, setRes, alertRes, bpRes] = await Promise.all([
        api.getHealth(),
        api.getSessions(),
        api.getAnalytics(),
        api.getSettings(),
        api.getAlerts(),
        api.getPendingBreakpoints(),
      ]);
      setFts5Enabled(Boolean(health.fts5Enabled));
      if (health.version) setServerVersion(health.version);
      setSessions(sessRes.sessions);
      setAnalytics(analRes);
      setSettings(setRes);
      setAlerts(alertRes.alerts);
      setUnreadAlertsCount(alertRes.unreadCount);
      setPendingBreakpoints(bpRes.pending);
      setMetaError(null);
      setAuthLocked(false);
    } catch (err) {
      if (err instanceof UnauthorizedError) {
        setAuthLocked(true);
      } else {
        const message = err instanceof Error ? err.message : 'Unable to reach Glassbox API';
        setMetaError(message);
        notifyErrorOnce('Server connection issue', err);
      }
    } finally {
      setMetaLoading(false);
    }
  }, [authVersion, notifyErrorOnce]);

  useEffect(() => {
    fetchTraces();
    return () => {
      tracesAbortRef.current?.abort();
    };
  }, [fetchTraces]);

  useEffect(() => {
    fetchMeta();
  }, [fetchMeta]);

  // Keep refs to latest callbacks so EventSource NEVER tears down on filter/search/sort/page changes
  const fetchTracesRef = useRef(fetchTraces);
  const fetchMetaRef = useRef(fetchMeta);
  const fetchActivityMetaRef = useRef(fetchActivityMeta);
  const fetchRecentPoolRef = useRef(fetchRecentPool);
  const fetchPendingBreakpointsRef = useRef(fetchPendingBreakpoints);
  const notifyRef = useRef(notify);
  const hasFiltersRef = useRef(false);

  fetchTracesRef.current = fetchTraces;
  fetchMetaRef.current = fetchMeta;
  fetchActivityMetaRef.current = fetchActivityMeta;
  fetchRecentPoolRef.current = fetchRecentPool;
  fetchPendingBreakpointsRef.current = fetchPendingBreakpoints;
  notifyRef.current = notify;
  hasFiltersRef.current = Boolean(
    period.start || debouncedSearch ||
      providerFilter !== 'all' ||
      statusFilter !== 'all' ||
      warningsOnly ||
      starredOnly ||
      pageOffset > 0,
  );

  const scheduleSseRefresh = useCallback((includeFullMeta = false) => {
    if (includeFullMeta) {
      pendingSseFullMetaRef.current = true;
    }
    if (sseRefreshTimerRef.current) return;
    sseRefreshTimerRef.current = setTimeout(() => {
      sseRefreshTimerRef.current = null;
      const doFullMeta = pendingSseFullMetaRef.current;
      pendingSseFullMetaRef.current = false;
      fetchTracesRef.current({ silent: true });
      if (hasFiltersRef.current) {
        fetchRecentPoolRef.current();
      }
      if (doFullMeta) {
        fetchMetaRef.current();
      } else {
        fetchActivityMetaRef.current();
      }
    }, SSE_REFRESH_COALESCE_MS);
  }, []);

  // TTL-prune orphaned liveStreams (60s without update) only while streams exist
  useEffect(() => {
    if (liveStreams.length === 0) return;
    const timer = setInterval(() => {
      const cutoff = Date.now() - LIVE_STREAM_TTL_MS;
      setLiveStreams((prev) => {
        const next = prev.filter((s) => s._lastSeenMs > cutoff);
        return next.length === prev.length ? prev : next;
      });
    }, 10_000);
    return () => clearInterval(timer);
  }, [liveStreams.length]);

  // Global Cmd+K / Ctrl+K shortcut
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPaletteOpen((open) => !open);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // Live SSE telemetry, streaming tokens, breakpoints & alert stream.
  // Depends ONLY on [authLocked, authVersion, scheduleSseRefresh] so typing/filtering never disconnects SSE!
  useEffect(() => {
    if (authLocked) {
      setSseConnected(false);
      return;
    }

    let hadDisconnected = false;
    const es = new EventSource(buildAuthorizedUrl('/api/stream'));

    const handleConnected = () => {
      setSseConnected(true);
      if (hadDisconnected) {
        hadDisconnected = false;
        setLiveStreams([]);
        scheduleSseRefresh(true);
      }
    };

    es.addEventListener('connected', handleConnected);
    es.onopen = handleConnected;
    es.onerror = () => {
      hadDisconnected = true;
      setSseConnected(false);
    };

    es.addEventListener('trace_start', (ev) => {
      try {
        const start = JSON.parse((ev as MessageEvent).data) as Omit<
          LiveStreamingTrace,
          'outputText' | 'ttftMs' | 'elapsedMs'
        >;
        const now = Date.now();
        setLiveStreams((prev) => [
          {
            ...start,
            outputText: '',
            ttftMs: null,
            elapsedMs: 0,
            _lastSeenMs: now,
          },
          ...prev.filter((s) => s.id !== start.id).slice(0, 9),
        ]);
      } catch {
        // ignore parse error
      }
    });

    es.addEventListener('trace_delta', (ev) => {
      try {
        const delta = JSON.parse((ev as MessageEvent).data) as {
          id: string;
          outputText: string;
          ttftMs: number | null;
          elapsedMs: number;
        };
        const now = Date.now();
        setLiveStreams((prev) =>
          prev.map((s) =>
            s.id === delta.id
              ? {
                  ...s,
                  outputText: delta.outputText,
                  ttftMs: delta.ttftMs,
                  elapsedMs: delta.elapsedMs,
                  _lastSeenMs: now,
                }
              : s,
          ),
        );
      } catch {
        // ignore parse error
      }
    });

    es.addEventListener('trace', (ev) => {
      try {
        const finished = JSON.parse((ev as MessageEvent).data) as { id?: string };
        if (finished.id) {
          setLiveStreams((prev) => prev.filter((s) => s.id !== finished.id));
        }
      } catch {
        // ignore parse error
      }
      scheduleSseRefresh(false);
    });

    es.addEventListener('breakpoint_paused', (ev) => {
      try {
        const bp = JSON.parse((ev as MessageEvent).data) as PendingBreakpoint;
        setPendingBreakpoints((prev) => [bp, ...prev.filter((p) => p.id !== bp.id)]);
        const phaseLabel = bp.phase === 'response' ? 'RESPONSE' : 'REQUEST';
        const statusPart =
          bp.phase === 'response' && bp.responseStatusCode
            ? ` · HTTP ${bp.responseStatusCode}`
            : '';
        notifyRef.current(
          'warn',
          `Breakpoint Hit [${phaseLabel}]: ${bp.ruleName}`,
          `${bp.agentName} · ${bp.model}${statusPart}`,
        );
      } catch {
        fetchPendingBreakpointsRef.current();
      }
    });

    es.addEventListener('breakpoint_resolved', (ev) => {
      try {
        const resolved = JSON.parse((ev as MessageEvent).data) as { id?: string };
        if (resolved.id) {
          setPendingBreakpoints((prev) => prev.filter((p) => p.id !== resolved.id));
        }
      } catch {
        fetchPendingBreakpointsRef.current();
      }
    });

    es.addEventListener('seed', () => scheduleSseRefresh(true));
    es.addEventListener('cleared', () => {
      setLiveStreams([]);
      scheduleSseRefresh(true);
    });
    es.addEventListener('alert', (ev) => {
      try {
        const alert = JSON.parse((ev as MessageEvent).data) as GuardrailAlert;
        notifyRef.current(
          alert.severity === 'critical' ? 'error' : 'warn',
          alert.title,
          alert.message,
        );
        setAlerts((prev) => [alert, ...prev.filter((a) => a.id !== alert.id)].slice(0, 100));
        if (!alert.acknowledged) {
          setUnreadAlertsCount((c) => c + 1);
        }
      } catch {
        scheduleSseRefresh(false);
      }
    });
    es.addEventListener('settings', (ev) => {
      try {
        setSettings(JSON.parse((ev as MessageEvent).data) as GlassboxSettings);
      } catch {
        scheduleSseRefresh(true);
      }
    });

    return () => {
      es.close();
      if (sseRefreshTimerRef.current) {
        clearTimeout(sseRefreshTimerRef.current);
        sseRefreshTimerRef.current = null;
      }
    };
  }, [authLocked, authVersion, scheduleSseRefresh]);

  const handleUpdateSettings = async (patch: Partial<GlassboxSettings>) => {
    try {
      const next = await api.updateSettings(patch);
      setSettings(next);
      if (patch.proxyMode) {
        notify('info', `Proxy mode -> ${patch.proxyMode.toUpperCase()}`);
      }
    } catch (err) {
      if (err instanceof UnauthorizedError) {
        setAuthLocked(true);
      } else {
        notifyErrorOnce('Failed to update settings', err);
      }
      throw err;
    }
  };

  const handleSeedDemo = async () => {
    setSeeding(true);
    try {
      const res = await api.seedDemo();
      await Promise.all([fetchTraces(), fetchMeta(), fetchRecentPool()]);
      notify(
        'success',
        `Seeded ${res.tracesSeeded} multi-agent traces`,
        'Prompts, alerts & cassettes ready',
      );
    } catch (err) {
      if (err instanceof UnauthorizedError) {
        setAuthLocked(true);
      } else {
        notifyErrorOnce('Failed to seed demo data', err);
      }
    } finally {
      setSeeding(false);
    }
  };

  const handleUnlockAuth = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    setUnlockingAuth(true);
    const previousToken = getStoredAuthToken();
    setStoredAuthToken(authDraft);
    try {
      await api.getSettings();
      setAuthLocked(false);
      setAuthVersion((v) => v + 1);
      notify('success', 'Authenticated with Glassbox server');
    } catch (err) {
      setStoredAuthToken(previousToken);
      if (err instanceof UnauthorizedError) {
        setAuthError('Invalid token. Check your --auth-token or GLASSBOX_AUTH_TOKEN value.');
      } else {
        setAuthError((err as Error).message);
      }
    } finally {
      setUnlockingAuth(false);
    }
  };

  const renderSettingsUnavailable = () => (
    <div className="rounded-xl border border-slate-800 bg-[#0c1018] p-10 text-center space-y-3">
      {metaLoading ? (
        <div className="text-sm text-slate-400">Loading Glassbox server configuration...</div>
      ) : (
        <>
          <div className="flex items-center justify-center gap-2 text-sm font-medium text-amber-300">
            <AlertTriangle className="w-4 h-4" />
            Unable to load server settings
          </div>
          {metaError && <div className="text-xs font-mono text-slate-400">{metaError}</div>}
          <button
            type="button"
            onClick={() => fetchMeta()}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-medium bg-cyan-500/15 hover:bg-cyan-500/25 text-cyan-200 border border-cyan-500/30 cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            Retry Connection
          </button>
        </>
      )}
    </div>
  );

  const totalWarnings =
    analytics?.warningsByCode.reduce((acc, w) => acc + w.count, 0) ?? 0;
  const crossViewTraces = recentTraces.length > 0 ? recentTraces : traces;

  return (
    <Layout
      activeTab={activeTab}
      onTabChange={setActiveTab}
      proxyMode={settings?.proxyMode ?? 'passthrough'}
      onModeChange={(mode) => {
        void handleUpdateSettings({ proxyMode: mode }).catch(() => undefined);
      }}
      sseConnected={sseConnected}
      serverVersion={serverVersion}
      traceCount={analytics?.totals.totalTraces ?? totalTraces}
      sessionCount={sessions.length}
      warningCount={totalWarnings}
      unreadAlertsCount={unreadAlertsCount}
      pendingBreakpointsCount={pendingBreakpoints.length}
      routingEnabled={settings?.routing?.enabled}
      recentAlerts={alerts}
      onSeedDemo={handleSeedDemo}
      onOpenSettings={() => {
        if (!settings) {
          void fetchMeta();
        }
        setShowSettings(true);
      }}
      onOpenCommandPalette={() => setPaletteOpen(true)}
      seeding={seeding}
    >
      {activeTab === 'dashboard' && (
        <Dashboard
          analytics={analytics}
          error={metaError}
          loading={metaLoading}
          traces={recentTraces}
          sessions={sessions}
          onRefresh={() => { void fetchMeta(); void fetchRecentPool(); }}
          onNavigate={setActiveTab}
          onTrace={(id) => {
            window.history.replaceState(null, '', '#trace=' + encodeURIComponent(id));
            setActiveTab('traces');
          }}
          onSession={(id) => {
            setFocusedSessionId(id);
            setActiveTab('sessions');
          }}
        />
      )}

      {activeTab === 'traces' && (
        <TracesView
          period={period} onPeriod={onPeriod} summary={summary}
          onCosts={() => setActiveTab('analytics')}
          traces={traces}
          totalTraces={totalTraces}
          pageSize={pageSize}
          pageOffset={pageOffset}
          onPageChange={setPageOffset}
          onPageSizeChange={handlePageSizeChange}
          sortBy={sortBy}
          sortDir={sortDir}
          onSortChange={handleSortChange}
          liveStreams={liveStreams}
          analytics={analytics}
          fts5Enabled={fts5Enabled}
          loading={loadingTraces}
          search={search}
          onSearchChange={handleSearchChange}
          providerFilter={providerFilter}
          onProviderChange={handleProviderChange}
          statusFilter={statusFilter}
          onStatusChange={handleStatusChange}
          warningsOnly={warningsOnly}
          onWarningsOnlyChange={handleWarningsOnlyChange}
          starredOnly={starredOnly}
          onStarredOnlyChange={handleStarredOnlyChange}
          onClearFilters={handleClearFilters}
          onRefresh={() => {
            fetchTraces();
            fetchActivityMeta();
          }}
          onSeedDemo={handleSeedDemo}
          onOpenReplay={(id) => {
            setReplayTraceId(id);
            setActiveTab('replay');
          }}
          onOpenSession={(sid) => {
            setFocusedSessionId(sid);
            setActiveTab('sessions');
          }}
          onOpenCompare={(leftId, rightId) => {
            setCompareLeftId(leftId);
            setCompareRightId(rightId);
            setActiveTab('compare');
          }}
          onNotify={notify}
        />
      )}

      {activeTab === 'sessions' && (
        <SessionsView
          sessions={sessions}
          initialSessionId={focusedSessionId}
          onOpenReplay={(id) => {
            setReplayTraceId(id);
            setActiveTab('replay');
          }}
          onDataChanged={() => {
            fetchTraces({ silent: true });
            fetchActivityMeta();
          }}
          onNotify={notify}
        />
      )}

      {activeTab === 'breakpoints' &&
        (settings ? (
          <BreakpointsView
            settings={settings}
            pending={pendingBreakpoints}
            onUpdateSettings={handleUpdateSettings}
            onRefreshPending={fetchPendingBreakpoints}
            onNotify={notify}
          />
        ) : (
          renderSettingsUnavailable()
        ))}

      {activeTab === 'gateway' &&
        (settings ? (
          <GatewayRoutingView
            settings={settings}
            onUpdateSettings={handleUpdateSettings}
            onNotify={notify}
          />
        ) : (
          renderSettingsUnavailable()
        ))}

      {activeTab === 'compare' && (
        <CompareView
          traces={crossViewTraces}
          initialLeftId={compareLeftId}
          initialRightId={compareRightId}
        />
      )}

      {activeTab === 'replay' && (
        <ReplayView
          traces={crossViewTraces}
          initialTraceId={replayTraceId}
          onReplaySaved={() => {
            fetchTraces({ silent: true });
            fetchRecentPool();
            fetchActivityMeta();
            notify('success', 'Time-Travel Replay saved');
          }}
        />
      )}

      {activeTab === 'prompts' && <PromptsView onNotify={notify} />}

      {activeTab === 'evals' && <EvalsView onNotify={notify} />}

      {activeTab === 'guardrails' &&
        (settings ? (
          <GuardrailsView
            settings={settings}
            alerts={alerts}
            onUpdateSettings={handleUpdateSettings}
            onInspectSession={(sid) => {
              setFocusedSessionId(sid);
              setActiveTab('sessions');
            }}
            onAlertsChanged={fetchActivityMeta}
            onNotify={notify}
          />
        ) : (
          renderSettingsUnavailable()
        ))}

      {activeTab === 'chaos' &&
        (settings ? (
          <ChaosCassettesView
            settings={settings}
            onUpdateSettings={handleUpdateSettings}
            onNotify={notify}
          />
        ) : (
          renderSettingsUnavailable()
        ))}

      {activeTab === 'analytics' && (
        <AnalyticsView
          period={period} onPeriod={onPeriod}
          analytics={analytics}
          loading={metaLoading}
          error={metaError}
          onRetry={fetchMeta}
          onSelectSession={(sid) => {
            setFocusedSessionId(sid);
            setActiveTab('sessions');
          }}
        />
      )}

      {showSettings && settings && (
        <SettingsModal
          settings={settings}
          onUpdateSettings={handleUpdateSettings}
          onClose={() => setShowSettings(false)}
          onAuthTokenChanged={() => {
            setAuthVersion((v) => v + 1);
          }}
          onDataChanged={() => {
            fetchTraces();
            fetchRecentPool();
            fetchMeta();
          }}
          onNotify={notify}
        />
      )}

      {activeTab !== 'breakpoints' && pendingBreakpoints.length > 0 && (
        <BreakpointInterceptModal
          pending={pendingBreakpoints}
          onOpenBreakpointsTab={() => setActiveTab('breakpoints')}
          onResolved={() => {
            fetchPendingBreakpoints();
            fetchTraces({ silent: true });
          }}
          onNotify={notify}
        />
      )}

      {authLocked && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Glassbox authentication required"
          className="fixed inset-0 z-[80] bg-black/80 backdrop-blur-sm flex items-center justify-center p-4"
        >
          <form
            onSubmit={handleUnlockAuth}
            className="w-full max-w-md rounded-2xl border border-slate-700 bg-[#0b1019] shadow-2xl p-6 space-y-4"
          >
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-amber-500/15 border border-amber-500/35 flex items-center justify-center">
                <Lock className="w-5 h-5 text-amber-300" />
              </div>
              <div>
                <h2 className="text-base font-semibold text-white">
                  Glassbox Auth Token Required
                </h2>
                <p className="text-xs text-slate-400">
                  This server is protected via <code className="text-amber-300">--auth-token</code>.
                </p>
              </div>
            </div>

            <div className="space-y-1.5">
              <label className="text-xs text-slate-300 flex items-center gap-1.5">
                <KeyRound className="w-3.5 h-3.5 text-cyan-400" />
                Bearer Token
              </label>
              <input
                type="password"
                autoFocus
                value={authDraft}
                onChange={(e) => setAuthDraft(e.target.value)}
                placeholder="Enter your GLASSBOX_AUTH_TOKEN..."
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-sm font-mono text-slate-100 focus:outline-none focus:border-cyan-500/60"
              />
            </div>

            {authError && (
              <div className="text-xs text-rose-300 bg-rose-500/10 border border-rose-500/30 rounded-lg px-3 py-2">
                {authError}
              </div>
            )}

            <button
              type="submit"
              disabled={unlockingAuth || !authDraft.trim()}
              className="w-full py-2 rounded-lg text-sm font-medium bg-cyan-500 hover:bg-cyan-400 disabled:opacity-50 text-slate-950 transition-colors cursor-pointer"
            >
              {unlockingAuth ? 'Verifying...' : 'Unlock Dashboard'}
            </button>
          </form>
        </div>
      )}

      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        traces={crossViewTraces}
        sessions={sessions}
        onNavigate={setActiveTab}
        onSelectTraceReplay={(id) => {
          setReplayTraceId(id);
          setActiveTab('replay');
        }}
        onSelectSession={(sid) => {
          setFocusedSessionId(sid);
          setActiveTab('sessions');
        }}
        onSwitchMode={(m) => {
          void handleUpdateSettings({ proxyMode: m }).catch(() => undefined);
        }}
        onSeedDemo={handleSeedDemo}
        onOpenSettings={() => {
          if (!settings) void fetchMeta();
          setShowSettings(true);
        }}
        onNotify={notify}
      />

      <ToastStack
        toasts={toasts}
        onDismiss={(id) => setToasts((prev) => prev.filter((t) => t.id !== id))}
      />
    </Layout>
  );
}
