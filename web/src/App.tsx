import React, { useCallback, useEffect, useState } from 'react';
import { KeyRound, Lock } from 'lucide-react';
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

export function App() {
  const [activeTab, setActiveTab] = useState<NavTab>('traces');
  const [traces, setTraces] = useState<TraceSummary[]>([]);
  const [totalTraces, setTotalTraces] = useState(0);
  const [loadingTraces, setLoadingTraces] = useState(true);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [analytics, setAnalytics] = useState<AnalyticsSummary | null>(null);
  const [settings, setSettings] = useState<GlassboxSettings | null>(null);
  const [alerts, setAlerts] = useState<GuardrailAlert[]>([]);
  const [unreadAlertsCount, setUnreadAlertsCount] = useState(0);
  const [pendingBreakpoints, setPendingBreakpoints] = useState<PendingBreakpoint[]>([]);
  const [liveStreams, setLiveStreams] = useState<LiveStreamingTrace[]>([]);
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
  const [authVersion, setAuthVersion] = useState(0);

  // Filters, Pagination & Sorting
  const [search, setSearch] = useState('');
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
  const handleSortChange = (col: SortColumn) => {
    if (col === sortBy) {
      setSortDir((prev) => (prev === 'desc' ? 'asc' : 'desc'));
    } else {
      setSortBy(col);
      setSortDir('desc');
    }
    setPageOffset(0);
  };

  const fetchTraces = useCallback(async () => {
    setLoadingTraces(true);
    try {
      const res = await api.getTraces({
        q: search || undefined,
        provider: providerFilter,
        status: statusFilter,
        hasWarnings: warningsOnly,
        starredOnly,
        sortBy,
        sortDir,
        limit: pageSize,
        offset: pageOffset,
      });
      setTraces(res.items);
      setTotalTraces(res.total);
      setAuthLocked(false);
    } catch (err) {
      if (err instanceof UnauthorizedError) {
        setAuthLocked(true);
      }
    } finally {
      setLoadingTraces(false);
    }
  }, [
    search,
    providerFilter,
    statusFilter,
    warningsOnly,
    starredOnly,
    sortBy,
    sortDir,
    pageSize,
    pageOffset,
    authVersion,
  ]);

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

  const fetchMeta = useCallback(async () => {
    try {
      const health = await api.getHealth();
      setFts5Enabled(Boolean(health.fts5Enabled));

      const [sessRes, analRes, setRes, alertRes, bpRes] = await Promise.all([
        api.getSessions(),
        api.getAnalytics(),
        api.getSettings(),
        api.getAlerts(),
        api.getPendingBreakpoints(),
      ]);
      setSessions(sessRes.sessions);
      setAnalytics(analRes);
      setSettings(setRes);
      setAlerts(alertRes.alerts);
      setUnreadAlertsCount(alertRes.unreadCount);
      setPendingBreakpoints(bpRes.pending);
      setAuthLocked(false);
    } catch (err) {
      if (err instanceof UnauthorizedError) {
        setAuthLocked(true);
      }
    }
  }, [authVersion]);

  useEffect(() => {
    fetchTraces();
  }, [fetchTraces]);

  useEffect(() => {
    fetchMeta();
  }, [fetchMeta]);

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

  // Live SSE telemetry, streaming tokens, breakpoints & alert stream
  useEffect(() => {
    if (authLocked) {
      setSseConnected(false);
      return;
    }

    const es = new EventSource(buildAuthorizedUrl('/api/stream'));
    es.addEventListener('connected', () => setSseConnected(true));
    es.onopen = () => setSseConnected(true);
    es.onerror = () => setSseConnected(false);

    const refreshAll = () => {
      fetchTraces();
      fetchMeta();
    };

    es.addEventListener('trace_start', (ev) => {
      try {
        const start = JSON.parse((ev as MessageEvent).data) as Omit<
          LiveStreamingTrace,
          'outputText' | 'ttftMs' | 'elapsedMs'
        >;
        setLiveStreams((prev) => [
          {
            ...start,
            outputText: '',
            ttftMs: null,
            elapsedMs: 0,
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
        setLiveStreams((prev) =>
          prev.map((s) =>
            s.id === delta.id
              ? {
                  ...s,
                  outputText: delta.outputText,
                  ttftMs: delta.ttftMs,
                  elapsedMs: delta.elapsedMs,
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
      refreshAll();
    });

    es.addEventListener('breakpoint_paused', (ev) => {
      try {
        const bp = JSON.parse((ev as MessageEvent).data) as PendingBreakpoint;
        setPendingBreakpoints((prev) => [bp, ...prev.filter((p) => p.id !== bp.id)]);
        notify('warn', `Breakpoint Hit: ${bp.ruleName}`, `${bp.agentName} · ${bp.model}`);
      } catch {
        fetchPendingBreakpoints();
      }
    });

    es.addEventListener('breakpoint_resolved', (ev) => {
      try {
        const resolved = JSON.parse((ev as MessageEvent).data) as { id?: string };
        if (resolved.id) {
          setPendingBreakpoints((prev) => prev.filter((p) => p.id !== resolved.id));
        }
      } catch {
        fetchPendingBreakpoints();
      }
    });

    es.addEventListener('seed', refreshAll);
    es.addEventListener('cleared', () => {
      setLiveStreams([]);
      refreshAll();
    });
    es.addEventListener('alert', (ev) => {
      try {
        const alert = JSON.parse((ev as MessageEvent).data) as GuardrailAlert;
        notify(alert.severity === 'critical' ? 'error' : 'warn', alert.title, alert.message);
      } catch {
        // ignore parse error
      }
      fetchMeta();
    });
    es.addEventListener('settings', (ev) => {
      try {
        setSettings(JSON.parse((ev as MessageEvent).data) as GlassboxSettings);
      } catch {
        fetchMeta();
      }
    });

    return () => {
      es.close();
    };
  }, [authLocked, authVersion, fetchTraces, fetchMeta, fetchPendingBreakpoints, notify]);

  const handleUpdateSettings = async (patch: Partial<GlassboxSettings>) => {
    const next = await api.updateSettings(patch);
    setSettings(next);
    if (patch.proxyMode) {
      notify('info', `Proxy mode -> ${patch.proxyMode.toUpperCase()}`);
    }
  };

  const handleSeedDemo = async () => {
    setSeeding(true);
    try {
      const res = await api.seedDemo();
      await Promise.all([fetchTraces(), fetchMeta()]);
      notify(
        'success',
        `Seeded ${res.tracesSeeded} multi-agent traces`,
        'Prompts, alerts & cassettes ready',
      );
    } finally {
      setSeeding(false);
    }
  };

  const handleUnlockAuth = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    setStoredAuthToken(authDraft);
    try {
      await api.getSettings();
      setAuthLocked(false);
      setAuthVersion((v) => v + 1);
      notify('success', 'Authenticated with Glassbox server');
    } catch (err) {
      if (err instanceof UnauthorizedError) {
        setAuthError('Invalid token. Check your --auth-token or GLASSBOX_AUTH_TOKEN value.');
      } else {
        setAuthError((err as Error).message);
      }
    }
  };

  const totalWarnings =
    analytics?.warningsByCode.reduce((acc, w) => acc + w.count, 0) ?? 0;

  return (
    <Layout
      activeTab={activeTab}
      onTabChange={setActiveTab}
      proxyMode={settings?.proxyMode ?? 'passthrough'}
      onModeChange={(mode) => handleUpdateSettings({ proxyMode: mode })}
      sseConnected={sseConnected}
      traceCount={analytics?.totals.totalTraces ?? totalTraces}
      sessionCount={sessions.length}
      warningCount={totalWarnings}
      unreadAlertsCount={unreadAlertsCount}
      pendingBreakpointsCount={pendingBreakpoints.length}
      routingEnabled={settings?.routing?.enabled}
      recentAlerts={alerts}
      onSeedDemo={handleSeedDemo}
      onOpenSettings={() => setShowSettings(true)}
      onOpenCommandPalette={() => setPaletteOpen(true)}
      seeding={seeding}
    >
      {activeTab === 'traces' && (
        <TracesView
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
          onRefresh={() => {
            fetchTraces();
            fetchMeta();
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
        />
      )}

      {activeTab === 'breakpoints' && settings && (
        <BreakpointsView
          settings={settings}
          pending={pendingBreakpoints}
          onUpdateSettings={handleUpdateSettings}
          onRefreshPending={fetchPendingBreakpoints}
          onNotify={notify}
        />
      )}

      {activeTab === 'gateway' && settings && (
        <GatewayRoutingView
          settings={settings}
          onUpdateSettings={handleUpdateSettings}
          onNotify={notify}
        />
      )}

      {activeTab === 'compare' && (
        <CompareView
          traces={traces}
          initialLeftId={compareLeftId}
          initialRightId={compareRightId}
        />
      )}

      {activeTab === 'replay' && (
        <ReplayView
          traces={traces}
          initialTraceId={replayTraceId}
          onReplaySaved={() => {
            fetchTraces();
            fetchMeta();
            notify('success', 'Time-Travel Replay saved');
          }}
        />
      )}

      {activeTab === 'prompts' && <PromptsView onNotify={notify} />}

      {activeTab === 'evals' && <EvalsView />}

      {activeTab === 'guardrails' && settings && (
        <GuardrailsView
          settings={settings}
          onUpdateSettings={handleUpdateSettings}
          onInspectSession={(sid) => {
            setFocusedSessionId(sid);
            setActiveTab('sessions');
          }}
          onAlertsChanged={fetchMeta}
          onNotify={notify}
        />
      )}

      {activeTab === 'chaos' && settings && (
        <ChaosCassettesView
          settings={settings}
          onUpdateSettings={handleUpdateSettings}
        />
      )}

      {activeTab === 'analytics' && (
        <AnalyticsView
          analytics={analytics}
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
          onDataChanged={() => {
            setAuthVersion((v) => v + 1);
            fetchTraces();
            fetchMeta();
          }}
        />
      )}

      {activeTab !== 'breakpoints' && pendingBreakpoints.length > 0 && (
        <BreakpointInterceptModal
          pending={pendingBreakpoints}
          onOpenBreakpointsTab={() => setActiveTab('breakpoints')}
          onResolved={() => {
            fetchPendingBreakpoints();
            fetchTraces();
          }}
        />
      )}

      {authLocked && (
        <div className="fixed inset-0 z-[80] bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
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
              className="w-full py-2 rounded-lg text-sm font-medium bg-cyan-500 hover:bg-cyan-400 text-slate-950 transition-colors cursor-pointer"
            >
              Unlock Dashboard
            </button>
          </form>
        </div>
      )}

      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        traces={traces}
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
        onSwitchMode={(m) => handleUpdateSettings({ proxyMode: m })}
        onSeedDemo={handleSeedDemo}
        onOpenSettings={() => setShowSettings(true)}
      />

      <ToastStack
        toasts={toasts}
        onDismiss={(id) => setToasts((prev) => prev.filter((t) => t.id !== id))}
      />
    </Layout>
  );
}
