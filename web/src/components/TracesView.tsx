import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ChevronLeft,
  ChevronRight,
  Columns2,
  FilterX,
  Radio,
  RefreshCw,
  Search,
  Star,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import {
  api,
  formatDuration,
  formatRelativeTime,
  formatTokens,
  formatUsd,
} from '../lib/api';
import type {
  AnalyticsSummary,
  LiveStreamingTrace,
  Provider,
  TraceRecord,
  TraceStatus,
  TraceSummary,
} from '../lib/types';
import { ProviderBadge, StatusBadge } from './Badges';
import { QuickStartCards } from './traces/QuickStartCards';
import { TraceInspectorDrawer } from './traces/TraceInspectorDrawer';

export type SortColumn = 'started_at' | 'cost_usd' | 'duration_ms' | 'total_tokens';
export type SortDirection = 'asc' | 'desc';

interface TracesViewProps {
  traces: TraceSummary[];
  totalTraces: number;
  pageSize: number;
  pageOffset: number;
  onPageChange: (nextOffset: number) => void;
  onPageSizeChange: (nextSize: number) => void;
  sortBy: SortColumn;
  sortDir: SortDirection;
  onSortChange: (col: SortColumn) => void;
  liveStreams: LiveStreamingTrace[];
  analytics: AnalyticsSummary | null;
  fts5Enabled: boolean;
  loading: boolean;
  search: string;
  onSearchChange: (v: string) => void;
  providerFilter: Provider | 'all';
  onProviderChange: (v: Provider | 'all') => void;
  statusFilter: TraceStatus | 'all';
  onStatusChange: (v: TraceStatus | 'all') => void;
  warningsOnly: boolean;
  onWarningsOnlyChange: (v: boolean) => void;
  starredOnly: boolean;
  onStarredOnlyChange: (v: boolean) => void;
  onClearFilters: () => void;
  onRefresh: () => void;
  onSeedDemo: () => void;
  onOpenReplay: (traceId: string) => void;
  onOpenSession: (sessionId: string) => void;
  onOpenCompare: (leftId: string, rightId: string) => void;
  onNotify: (tone: 'info' | 'success' | 'warn' | 'error', title: string, detail?: string) => void;
}

export function TracesView({
  traces,
  totalTraces,
  pageSize,
  pageOffset,
  onPageChange,
  onPageSizeChange,
  sortBy,
  sortDir,
  onSortChange,
  liveStreams,
  analytics,
  fts5Enabled,
  loading,
  search,
  onSearchChange,
  providerFilter,
  onProviderChange,
  statusFilter,
  onStatusChange,
  warningsOnly,
  onWarningsOnlyChange,
  starredOnly,
  onStarredOnlyChange,
  onClearFilters,
  onRefresh,
  onSeedDemo,
  onOpenReplay,
  onOpenSession,
  onOpenCompare,
  onNotify,
}: TracesViewProps) {
  const [selectedId, setSelectedId] = useState<string | null>(() =>
    new URLSearchParams(window.location.hash.slice(1)).get('trace'),
  );
  useEffect(() => {
    if (new URLSearchParams(window.location.hash.slice(1)).has('trace')) {
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
    }
  }, []);
  const [detail, setDetail] = useState<TraceRecord | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [compareIds, setCompareIds] = useState<string[]>([]);
  const [focusedIndex, setFocusedIndex] = useState<number>(-1);
  const [showQuickStart, setShowQuickStart] = useState(false);
  const rowRefs = useRef<Array<HTMLTableRowElement | null>>([]);

  useEffect(() => {
    if (!selectedId) {
      setDetail(null);
      return;
    }
    let cancelled = false;
    setDetailLoading(true);
    api
      .getTrace(selectedId)
      .then((t) => {
        if (!cancelled) setDetail(t);
      })
      .catch((err) => {
        if (!cancelled) {
          setDetail(null);
          onNotify('error', 'Failed to load trace details', (err as Error).message);
        }
      })
      .finally(() => {
        if (!cancelled) setDetailLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedId, onNotify]);

  // Clamp focusedIndex when traces list shrinks
  useEffect(() => {
    setFocusedIndex((idx) => {
      if (traces.length === 0) return -1;
      if (idx >= traces.length) return traces.length - 1;
      return idx;
    });
  }, [traces.length]);

  useEffect(() => {
    if (focusedIndex >= 0) {
      rowRefs.current[focusedIndex]?.scrollIntoView({ block: 'nearest' });
    }
  }, [focusedIndex]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      // Do not hijack keyboard events while a higher-level dialog is open
      if (document.querySelector('[role="dialog"][aria-modal="true"]') && !selectedId) {
        return;
      }

      if (traces.length === 0) return;

      if (e.key === 'j' || e.key === 'ArrowDown') {
        e.preventDefault();
        setFocusedIndex((idx) => Math.min(traces.length - 1, idx + 1));
      } else if (e.key === 'k' || e.key === 'ArrowUp') {
        e.preventDefault();
        setFocusedIndex((idx) => Math.max(0, idx <= 0 ? 0 : idx - 1));
      } else if (e.key === 'Enter' && focusedIndex >= 0 && traces[focusedIndex]) {
        e.preventDefault();
        setSelectedId(traces[focusedIndex]!.id);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [traces, focusedIndex, selectedId]);

  const handleToggleStar = async (e: React.MouseEvent, t: TraceSummary) => {
    e.stopPropagation();
    try {
      await api.updateTraceMeta(t.id, { starred: !t.starred });
      onRefresh();
    } catch (err) {
      onNotify('error', 'Failed to update bookmark', (err as Error).message);
    }
  };

  const toggleCompareId = (id: string) => {
    setCompareIds((prev) => {
      if (prev.includes(id)) return prev.filter((x) => x !== id);
      if (prev.length >= 2) return [prev[1]!, id];
      return [...prev, id];
    });
  };

  const handleClear = async () => {
    if (!window.confirm('Clear all captured traces from SQLite?')) return;
    try {
      await api.clearTraces();
      setSelectedId(null);
      setCompareIds([]);
      onRefresh();
      onNotify('info', 'All traces cleared');
    } catch (err) {
      onNotify('error', 'Failed to clear traces', (err as Error).message);
    }
  };

  const renderSortIcon = (col: SortColumn) => {
    if (sortBy !== col) return null;
    return sortDir === 'asc' ? (
      <ArrowUp className="w-3 h-3 inline ml-1 text-cyan-400" />
    ) : (
      <ArrowDown className="w-3 h-3 inline ml-1 text-cyan-400" />
    );
  };

  const hasActiveFilters = Boolean(
    search.trim() ||
      providerFilter !== 'all' ||
      statusFilter !== 'all' ||
      warningsOnly ||
      starredOnly,
  );
  const dbTotalTraces = analytics?.totals.totalTraces ?? totalTraces;
  const isTrulyEmptyDb = !loading && dbTotalTraces === 0 && totalTraces === 0 && traces.length === 0 && liveStreams.length === 0 && !hasActiveFilters;
  const isEmptyFilteredResult = !loading && traces.length === 0 && liveStreams.length === 0 && (hasActiveFilters || dbTotalTraces > 0);

  const pageStart = totalTraces === 0 ? 0 : Math.min(totalTraces, pageOffset + 1);
  const pageEnd = Math.min(totalTraces, pageOffset + traces.length);
  const totalPages = Math.max(1, Math.ceil(totalTraces / pageSize));
  const currentPage = Math.min(totalPages, Math.floor(pageOffset / pageSize) + 1);

  const totals = analytics?.totals;

  return (
    <div className="space-y-4">
      {/* KPI Ribbon */}
      {totals && (
        <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
          <div className="rounded-xl border border-slate-800/90 bg-[#0c1018] p-3.5">
            <div className="text-[11px] text-slate-400">Captured Traces</div>
            <div className="text-xl font-bold font-mono text-white mt-0.5">
              {totals.totalTraces.toLocaleString()}
            </div>
            <div className="text-[11px] text-slate-500 mt-0.5">
              {totals.totalSessions} session(s)
            </div>
          </div>
          <div className="rounded-xl border border-slate-800/90 bg-[#0c1018] p-3.5">
            <div className="text-[11px] text-slate-400">Total Spend</div>
            <div className="text-xl font-bold font-mono text-emerald-300 mt-0.5">
              {formatUsd(totals.totalCostUsd)}
            </div>
            <div className="text-[11px] text-cyan-400/80 mt-0.5">
              Saved {formatUsd(totals.savedCostUsd)} via cache
            </div>
          </div>
          <div className="rounded-xl border border-slate-800/90 bg-[#0c1018] p-3.5">
            <div className="text-[11px] text-slate-400">Latency (Avg / p95)</div>
            <div className="text-xl font-bold font-mono text-slate-100 mt-0.5">
              {formatDuration(totals.avgDurationMs)}
            </div>
            <div className="text-[11px] text-slate-500 mt-0.5">
              p95 {formatDuration(totals.p95DurationMs)} · TTFT {totals.avgTtftMs}ms
            </div>
          </div>
          <div className="rounded-xl border border-slate-800/90 bg-[#0c1018] p-3.5">
            <div className="text-[11px] text-slate-400">Tokens Processed</div>
            <div className="text-xl font-bold font-mono text-cyan-200 mt-0.5">
              {formatTokens(totals.totalInputTokens + totals.totalOutputTokens)}
            </div>
            <div className="text-[11px] text-slate-500 mt-0.5">
              {formatTokens(totals.totalCachedTokens)} cached tokens
            </div>
          </div>
          <div className="rounded-xl border border-slate-800/90 bg-[#0c1018] p-3.5 col-span-2 lg:col-span-1">
            <div className="text-[11px] text-slate-400">Reliability & Privacy</div>
            <div className="text-xl font-bold font-mono text-amber-200 mt-0.5">
              {totals.errorRatePct}% err
            </div>
            <div className="text-[11px] text-slate-500 mt-0.5">
              {totals.totalRedactions} secrets/PII redacted
            </div>
          </div>
        </div>
      )}

      {/* Search & Filter Toolbar */}
      <div className="rounded-xl border border-slate-800/90 bg-[#0c1018] p-3 space-y-2.5">
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="relative flex-1 min-w-[220px]">
            <Search className="w-4 h-4 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              value={search}
              onChange={(e) => onSearchChange(e.target.value)}
              aria-label="Search traces"
              placeholder={
                fts5Enabled
                  ? 'Full-text FTS5 search prompts, models, responses, tags, notes...'
                  : 'Search prompts, models, responses, tags...'
              }
              className="w-full pl-9 pr-20 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-cyan-500/50"
            />
            <div className="absolute right-2.5 top-1/2 -translate-y-1/2 flex items-center gap-1.5">
              {search && (
                <button
                  type="button"
                  onClick={() => onSearchChange('')}
                  aria-label="Clear search query"
                  className="text-slate-500 hover:text-slate-200 cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
              {fts5Enabled && (
                <span className="text-[9px] font-mono px-1.5 py-0.5 rounded bg-cyan-500/10 border border-cyan-500/25 text-cyan-300">
                  FTS5
                </span>
              )}
            </div>
          </div>

          <select
            aria-label="Filter by provider"
            value={providerFilter}
            onChange={(e) => onProviderChange(e.target.value as Provider | 'all')}
            className="px-2.5 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-200"
          >
            <option value="all">All Providers</option>
            <option value="openai">OpenAI</option>
            <option value="anthropic">Anthropic</option>
            <option value="gemini">Gemini</option>
            <option value="azure">Azure</option>
            <option value="bedrock">Bedrock</option>
            <option value="ollama">Ollama</option>
            <option value="mcp">MCP</option>
            <option value="custom">Custom / OTel</option>
          </select>

          <select
            aria-label="Filter by status"
            value={statusFilter}
            onChange={(e) => onStatusChange(e.target.value as TraceStatus | 'all')}
            className="px-2.5 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-200"
          >
            <option value="all">All Status</option>
            <option value="ok">OK</option>
            <option value="error">Error</option>
            <option value="cached">Cached</option>
            <option value="chaos_injected">Chaos Fault</option>
          </select>

          <button
            type="button"
            onClick={() => setShowQuickStart(!showQuickStart)}
            className={`inline-flex items-center gap-1.5 px-2.5 py-2 rounded-lg text-xs font-medium border cursor-pointer ${
              showQuickStart
                ? 'bg-cyan-500/15 border-cyan-500/35 text-cyan-200'
                : 'bg-slate-950 border-slate-800 text-slate-300 hover:border-slate-700'
            }`}
          >
            <Terminal className="w-3.5 h-3.5" />
            SDK Setup
          </button>

          <button
            type="button"
            onClick={onRefresh}
            aria-label="Refresh traces"
            title="Refresh"
            className="p-2 rounded-lg bg-slate-950 border border-slate-800 text-slate-400 hover:text-white cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin text-cyan-400' : ''}`} />
          </button>

          {dbTotalTraces > 0 && (
            <button
              type="button"
              onClick={handleClear}
              aria-label="Clear all traces"
              title="Clear all traces"
              className="p-2 rounded-lg bg-slate-950 border border-slate-800 text-slate-400 hover:text-rose-300 cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        {/* Quick Filter Chips & Bulk Compare */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => onWarningsOnlyChange(!warningsOnly)}
              className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] border cursor-pointer ${
                warningsOnly
                  ? 'bg-amber-500/15 border-amber-500/35 text-amber-200'
                  : 'bg-slate-900/70 border-slate-800 text-slate-400 hover:text-slate-200'
              }`}
            >
              <AlertTriangle className="w-3 h-3" />
              Warnings Only
            </button>
            <button
              type="button"
              onClick={() => onStarredOnlyChange(!starredOnly)}
              className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] border cursor-pointer ${
                starredOnly
                  ? 'bg-amber-500/15 border-amber-500/35 text-amber-200'
                  : 'bg-slate-900/70 border-slate-800 text-slate-400 hover:text-slate-200'
              }`}
            >
              <Star className="w-3 h-3" />
              Bookmarked
            </button>
            <button
              type="button"
              onClick={() => onProviderChange(providerFilter === 'mcp' ? 'all' : 'mcp')}
              className={`px-2.5 py-1 rounded-full text-[11px] border cursor-pointer ${
                providerFilter === 'mcp'
                  ? 'bg-purple-500/15 border-purple-500/35 text-purple-200'
                  : 'bg-slate-900/70 border-slate-800 text-slate-400 hover:text-slate-200'
              }`}
            >
              MCP Tool Calls
            </button>
            <button
              type="button"
              onClick={() => onStatusChange(statusFilter === 'error' ? 'all' : 'error')}
              className={`px-2.5 py-1 rounded-full text-[11px] border cursor-pointer ${
                statusFilter === 'error'
                  ? 'bg-rose-500/15 border-rose-500/35 text-rose-200'
                  : 'bg-slate-900/70 border-slate-800 text-slate-400 hover:text-slate-200'
              }`}
            >
              Errors Only
            </button>
            {hasActiveFilters && (
              <button
                type="button"
                onClick={onClearFilters}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] border border-cyan-500/30 bg-cyan-500/10 text-cyan-200 hover:bg-cyan-500/20 cursor-pointer"
              >
                <FilterX className="w-3 h-3" />
                Clear Filters
              </button>
            )}
          </div>

          <div className="flex items-center gap-2 text-[11px] text-slate-500">
            {compareIds.length === 2 ? (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => onOpenCompare(compareIds[0]!, compareIds[1]!)}
                  className="inline-flex items-center gap-1.5 px-3 py-1 rounded-lg bg-cyan-500 text-slate-950 font-semibold text-xs hover:bg-cyan-400 cursor-pointer"
                >
                  <Columns2 className="w-3.5 h-3.5" />
                  Compare 2 Selected Traces
                </button>
                <button
                  type="button"
                  onClick={() => setCompareIds([])}
                  aria-label="Clear compare selection"
                  className="p-1 rounded text-slate-400 hover:text-white cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            ) : compareIds.length === 1 ? (
              <span className="inline-flex items-center gap-1.5 font-mono text-cyan-300">
                1 selected ({compareIds[0]}) — select 1 more to diff
                <button
                  type="button"
                  onClick={() => setCompareIds([])}
                  className="text-slate-400 hover:text-white underline cursor-pointer"
                >
                  clear
                </button>
              </span>
            ) : (
              <span className="hidden sm:inline font-mono">
                j/k navigate · ↵ inspect · select 2 checkboxes to diff
              </span>
            )}
          </div>
        </div>
      </div>

      {showQuickStart && <QuickStartCards compact onSeedDemo={onSeedDemo} />}

      {/* Live Streaming Banner / Rows */}
      {liveStreams.length > 0 && (
        <div className="rounded-xl border border-cyan-500/40 bg-cyan-950/20 p-3 space-y-2">
          <div className="flex items-center gap-2 text-xs font-semibold text-cyan-200">
            <Radio className="w-3.5 h-3.5 text-cyan-400 animate-pulse" />
            Live In-Flight SSE Streams ({liveStreams.length})
          </div>
          {liveStreams.map((ls) => (
            <div
              key={ls.id}
              className="rounded-lg border border-cyan-500/25 bg-[#080e18] p-3 space-y-1.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex items-center gap-2">
                  <span className="w-2 h-2 rounded-full bg-cyan-400 animate-ping" />
                  <ProviderBadge provider={ls.provider} />
                  <span className="font-mono font-semibold text-white">{ls.model}</span>
                  <span className="text-slate-400">{ls.agentName}</span>
                </div>
                <div className="font-mono text-[11px] text-cyan-300">
                  TTFT {ls.ttftMs !== null ? `${ls.ttftMs}ms` : '…'} · {formatDuration(ls.elapsedMs)}
                </div>
              </div>
              <div className="text-[11px] text-slate-400 truncate">
                Prompt: {ls.previewInput}
              </div>
              <div className="text-xs font-mono text-emerald-200/95 bg-black/40 rounded p-2 max-h-28 overflow-y-auto whitespace-pre-wrap">
                {ls.outputText || 'Waiting for first token...'}
                <span className="inline-block w-1.5 h-3.5 bg-cyan-400 ml-0.5 animate-pulse align-middle" />
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Traces Table, Empty Filtered State, or Truly Empty DB Onboarding */}
      {isTrulyEmptyDb ? (
        <QuickStartCards onSeedDemo={onSeedDemo} />
      ) : isEmptyFilteredResult ? (
        <div className="rounded-xl border border-slate-800/90 bg-[#0c1018] p-10 text-center space-y-3">
          <div className="text-sm font-medium text-slate-200">
            No traces match your active filters
          </div>
          <div className="text-xs text-slate-400">
            {dbTotalTraces > 0
              ? `${dbTotalTraces.toLocaleString()} total trace(s) exist in SQLite, but none matched your current search or filter criteria.`
              : 'Try broadening your search query or clearing active filters.'}
          </div>
          {hasActiveFilters && (
            <button
              type="button"
              onClick={onClearFilters}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-semibold bg-cyan-500 hover:bg-cyan-400 text-slate-950 cursor-pointer"
            >
              <FilterX className="w-3.5 h-3.5" />
              Clear All Filters
            </button>
          )}
        </div>
      ) : (
        <div className="rounded-xl border border-slate-800/90 bg-[#0c1018] overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-xs border-collapse">
              <thead>
                <tr className="border-b border-slate-800 bg-slate-950/70 text-[11px] text-slate-400 uppercase tracking-wider">
                  <th className="py-2.5 pl-3 pr-1 w-8 text-left" aria-label="Select to compare" />
                  <th className="py-2.5 px-2 w-8 text-left" aria-label="Bookmark" />
                  <th
                    onClick={() => onSortChange('started_at')}
                    className="py-2.5 px-3 text-left cursor-pointer hover:text-white select-none"
                  >
                    Time / Agent {renderSortIcon('started_at')}
                  </th>
                  <th className="py-2.5 px-3 text-left">Provider / Model</th>
                  <th className="py-2.5 px-3 text-left">Prompt & Output Preview</th>
                  <th className="py-2.5 px-3 text-left">Status</th>
                  <th
                    onClick={() => onSortChange('total_tokens')}
                    className="py-2.5 px-3 text-right cursor-pointer hover:text-white select-none"
                  >
                    Tokens {renderSortIcon('total_tokens')}
                  </th>
                  <th
                    onClick={() => onSortChange('duration_ms')}
                    className="py-2.5 px-3 text-right cursor-pointer hover:text-white select-none"
                  >
                    Latency {renderSortIcon('duration_ms')}
                  </th>
                  <th
                    onClick={() => onSortChange('cost_usd')}
                    className="py-2.5 pl-3 pr-4 text-right cursor-pointer hover:text-white select-none"
                  >
                    Cost {renderSortIcon('cost_usd')}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {traces.map((t, idx) => {
                  const isFocused = idx === focusedIndex || t.id === selectedId;
                  const isChecked = compareIds.includes(t.id);
                  return (
                    <tr
                      key={t.id}
                      ref={(el) => {
                        rowRefs.current[idx] = el;
                      }}
                      onClick={() => {
                        setFocusedIndex(idx);
                        setSelectedId(t.id);
                      }}
                      className={`transition-colors cursor-pointer ${
                        isFocused ? 'bg-cyan-500/8' : 'hover:bg-slate-900/55'
                      }`}
                    >
                      <td
                        className="py-2.5 pl-3 pr-1"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <input
                          type="checkbox"
                          checked={isChecked}
                          onChange={() => toggleCompareId(t.id)}
                          aria-label={`Select trace ${t.id} for comparison`}
                          className="accent-cyan-400 cursor-pointer"
                        />
                      </td>
                      <td
                        className="py-2.5 px-1.5"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <button
                          type="button"
                          onClick={(e) => handleToggleStar(e, t)}
                          aria-label={t.starred ? `Unbookmark trace ${t.id}` : `Bookmark trace ${t.id}`}
                          aria-pressed={t.starred}
                          className="p-0.5 rounded hover:bg-slate-800 cursor-pointer"
                        >
                          <Star
                            className={`w-3.5 h-3.5 ${
                              t.starred
                                ? 'text-amber-400 fill-amber-400'
                                : 'text-slate-600 hover:text-amber-300'
                            }`}
                          />
                        </button>
                      </td>
                      <td className="py-2.5 px-3 whitespace-nowrap">
                        <div className="font-medium text-slate-200">{t.agentName}</div>
                        <div className="text-[10px] font-mono text-slate-500">
                          {formatRelativeTime(t.startedAt)} · {t.id}
                        </div>
                      </td>
                      <td className="py-2.5 px-3 whitespace-nowrap">
                        <div className="flex items-center gap-1.5">
                          <ProviderBadge provider={t.provider} />
                          <span className="font-mono text-slate-200">{t.model}</span>
                        </div>
                        {t.tags.length > 0 && (
                          <div className="flex flex-wrap gap-1 mt-1">
                            {t.tags.slice(0, 3).map((tag) => (
                              <span
                                key={tag}
                                className="text-[9px] font-mono px-1.5 py-0.2 rounded bg-slate-900 border border-slate-800 text-slate-400"
                              >
                                {tag}
                              </span>
                            ))}
                          </div>
                        )}
                      </td>
                      <td className="py-2.5 px-3 max-w-[340px]">
                        <div className="text-slate-200 truncate">{t.previewInput}</div>
                        <div className="text-[11px] text-slate-500 truncate mt-0.5">
                          {t.previewOutput || '—'}
                        </div>
                      </td>
                      <td className="py-2.5 px-3 whitespace-nowrap">
                        <div className="flex items-center gap-1.5">
                          <StatusBadge status={t.status} httpStatus={t.httpStatus} />
                          {t.warningCount > 0 && (
                            <span
                              title={`${t.warningCount} diagnostic warning(s)`}
                              className={`inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] font-mono ${
                                t.highestSeverity === 'critical'
                                  ? 'bg-rose-500/15 text-rose-300 border border-rose-500/30'
                                  : 'bg-amber-500/15 text-amber-300 border border-amber-500/30'
                              }`}
                            >
                              <AlertTriangle className="w-2.5 h-2.5" />
                              {t.warningCount}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono text-slate-300 whitespace-nowrap">
                        <div>{formatTokens(t.totalTokens)}</div>
                        <div className="text-[10px] text-slate-500">
                          {formatTokens(t.inputTokens)}/{formatTokens(t.outputTokens)}
                        </div>
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono text-slate-300 whitespace-nowrap">
                        <div>{formatDuration(t.durationMs)}</div>
                        {t.ttftMs !== null && (
                          <div className="text-[10px] text-cyan-400">TTFT {t.ttftMs}ms</div>
                        )}
                      </td>
                      <td className="py-2.5 pl-3 pr-4 text-right font-mono text-emerald-300 whitespace-nowrap">
                        {formatUsd(t.costUsd)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* Server-Side Pagination Footer */}
          <div className="px-4 py-2.5 border-t border-slate-800 bg-slate-950/60 flex flex-wrap items-center justify-between gap-3 text-xs">
            <div className="text-slate-400 font-mono">
              Showing <span className="text-slate-200">{pageStart}–{pageEnd}</span> of{' '}
              <span className="text-slate-200">{totalTraces}</span> trace(s)
            </div>
            <div className="flex items-center gap-3">
              <div className="flex items-center gap-1.5 text-slate-400">
                <span>Rows:</span>
                <select
                  aria-label="Rows per page"
                  value={pageSize}
                  onChange={(e) => onPageSizeChange(Number(e.target.value))}
                  className="px-2 py-1 rounded bg-slate-900 border border-slate-800 text-xs font-mono text-slate-200"
                >
                  <option value={25}>25</option>
                  <option value={50}>50</option>
                  <option value={100}>100</option>
                </select>
              </div>
              <div className="flex items-center gap-1 font-mono text-slate-300">
                <button
                  type="button"
                  aria-label="Previous page"
                  disabled={pageOffset === 0}
                  onClick={() => onPageChange(Math.max(0, pageOffset - pageSize))}
                  className="p-1.5 rounded-lg bg-slate-900 border border-slate-800 hover:border-slate-700 disabled:opacity-35 cursor-pointer"
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                </button>
                <span className="px-2 text-[11px]">
                  Page {currentPage} / {totalPages}
                </span>
                <button
                  type="button"
                  aria-label="Next page"
                  disabled={pageOffset + pageSize >= totalTraces}
                  onClick={() => onPageChange(pageOffset + pageSize)}
                  className="p-1.5 rounded-lg bg-slate-900 border border-slate-800 hover:border-slate-700 disabled:opacity-35 cursor-pointer"
                >
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Slide-Over Trace Inspector */}
      <TraceInspectorDrawer
        trace={detail}
        loading={detailLoading}
        onClose={() => setSelectedId(null)}
        onUpdated={(updated) => {
          setDetail(updated);
          onRefresh();
        }}
        onDeleted={onRefresh}
        onOpenReplay={onOpenReplay}
        onOpenSession={onOpenSession}
        onNotify={onNotify}
      />
    </div>
  );
}
