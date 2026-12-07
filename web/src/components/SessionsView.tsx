import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Clock,
  Eye,
  Flame,
  GitBranch,
  History,
  Layers,
  Network,
  Wrench,
} from 'lucide-react';
import { api, formatDuration, formatRelativeTime, formatTokens, formatUsd } from '../lib/api';
import type { SessionSpan, SessionSummary, SessionWaterfall, TraceRecord } from '../lib/types';
import { ProviderBadge, StatusBadge } from './Badges';
import { TraceInspectorDrawer } from './traces/TraceInspectorDrawer';

interface SessionsViewProps {
  sessions: SessionSummary[];
  initialSessionId: string | null;
  onOpenReplay: (traceId: string) => void;
  onDataChanged?: () => void;
  onNotify?: (tone: 'info' | 'success' | 'warn' | 'error', title: string, detail?: string) => void;
}

interface DagNode {
  span: SessionSpan;
  index: number;
  x: number;
  y: number;
  depth: number;
  parentIndex: number | null;
}

function buildExecutionDag(spans: SessionSpan[]): {
  nodes: DagNode[];
  width: number;
  height: number;
} {
  const indexById = new Map<string, number>();
  spans.forEach((s, i) => indexById.set(s.traceId, i));

  // Resolve explicit parentTraceId or link sequentially inside the session
  const parentIndices: Array<number | null> = spans.map((s, i) => {
    if (s.parentTraceId && indexById.has(s.parentTraceId)) {
      const pIdx = indexById.get(s.parentTraceId)!;
      if (pIdx !== i) return pIdx;
    }
    return i > 0 ? i - 1 : null;
  });

  // Compute depth per node without arbitrary cap (cycle-safe via seen set)
  const depths = new Array<number>(spans.length).fill(0);
  for (let i = 0; i < spans.length; i++) {
    let d = 0;
    let cur: number | null = parentIndices[i] ?? null;
    const seen = new Set<number>([i]);
    while (cur !== null && !seen.has(cur)) {
      seen.add(cur);
      d++;
      cur = parentIndices[cur] ?? null;
    }
    depths[i] = d;
  }

  // Group nodes by depth column (left-to-right flow)
  const byCol = new Map<number, number[]>();
  depths.forEach((d, idx) => {
    const arr = byCol.get(d) ?? [];
    arr.push(idx);
    byCol.set(d, arr);
  });

  const colWidth = 235;
  const rowHeight = 108;
  const padX = 24;
  const padY = 24;

  const nodes: DagNode[] = [];
  let maxX = 480;
  let maxY = 220;

  for (const [col, indices] of byCol.entries()) {
    indices.forEach((spanIdx, row) => {
      const x = padX + col * colWidth;
      const y = padY + row * rowHeight;
      maxX = Math.max(maxX, x + 220);
      maxY = Math.max(maxY, y + 96);
      nodes.push({
        span: spans[spanIdx]!,
        index: spanIdx,
        x,
        y,
        depth: col,
        parentIndex: parentIndices[spanIdx] ?? null,
      });
    });
  }

  nodes.sort((a, b) => a.index - b.index);
  return { nodes, width: maxX, height: maxY };
}

export function SessionsView({
  sessions,
  initialSessionId,
  onOpenReplay,
  onDataChanged,
  onNotify,
}: SessionsViewProps) {
  const [selectedId, setSelectedId] = useState<string | null>(
    initialSessionId ?? sessions[0]?.sessionId ?? null,
  );
  const [waterfall, setWaterfall] = useState<SessionWaterfall | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<'waterfall' | 'dag'>('waterfall');
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);

  // In-context Trace Inspector Drawer state
  const [inspectTraceId, setInspectTraceId] = useState<string | null>(null);
  const [inspectDetail, setInspectDetail] = useState<TraceRecord | null>(null);
  const [inspectLoading, setInspectLoading] = useState(false);

  useEffect(() => {
    if (initialSessionId) setSelectedId(initialSessionId);
  }, [initialSessionId]);

  useEffect(() => {
    if (!selectedId && sessions.length > 0) {
      setSelectedId(sessions[0]!.sessionId);
    }
  }, [sessions, selectedId]);

  // Track live session mutation signature so active waterfall auto-refreshes on SSE updates
  const activeSessionSummary = sessions.find((s) => s.sessionId === selectedId);
  const sessionRefreshKey = activeSessionSummary
    ? `${activeSessionSummary.traceCount}:${activeSessionSummary.lastActivityAt}:${activeSessionSummary.totalCostUsd}`
    : '';

  useEffect(() => {
    if (!selectedId) {
      setWaterfall(null);
      setLoadError(null);
      return;
    }
    let cancelled = false;
    // Only show loading placeholder on session change, not live incremental refreshes
    setLoading((prev) => prev || waterfall?.session.sessionId !== selectedId);
    setLoadError(null);
    api
      .getSessionWaterfall(selectedId)
      .then((res) => {
        if (!cancelled) {
          setWaterfall(res);
          setSelectedNodeId((prev) =>
            prev && res.spans.some((s) => s.traceId === prev)
              ? prev
              : res.spans[0]?.traceId ?? null,
          );
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setWaterfall(null);
          setLoadError((err as Error).message || 'Failed to load session waterfall');
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedId, sessionRefreshKey]);

  // Fetch trace details when inspecting a span from Waterfall/DAG
  useEffect(() => {
    if (!inspectTraceId) {
      setInspectDetail(null);
      return;
    }
    let cancelled = false;
    setInspectLoading(true);
    api
      .getTrace(inspectTraceId)
      .then((t) => {
        if (!cancelled) setInspectDetail(t);
      })
      .catch((err) => {
        if (!cancelled) {
          setInspectDetail(null);
          onNotify?.('error', 'Failed to load span trace', (err as Error).message);
        }
      })
      .finally(() => {
        if (!cancelled) setInspectLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [inspectTraceId, onNotify]);

  const dag = useMemo(
    () => (waterfall ? buildExecutionDag(waterfall.spans) : null),
    [waterfall],
  );

  const selectedDagSpan =
    waterfall?.spans.find((s) => s.traceId === selectedNodeId) ?? waterfall?.spans[0] ?? null;

  const totalWindowMs = waterfall
    ? Math.max(
        1,
        ...waterfall.spans.map((s) => s.offsetMs + Math.max(100, s.durationMs)),
      )
    : 1;

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
      {/* Left Session List */}
      <div className="lg:col-span-4 space-y-2.5">
        <div className="text-xs font-semibold uppercase tracking-wider text-slate-400 px-1">
          Captured Agent Sessions ({sessions.length})
        </div>
        {sessions.length === 0 ? (
          <div className="rounded-xl border border-slate-800 bg-[#0c1018] p-6 text-xs text-slate-400">
            No multi-turn sessions yet. Send requests with{' '}
            <code className="text-cyan-300">x-glassbox-session</code> header, run{' '}
            <code className="text-cyan-300">glassbox wrap</code>, or click Seed Demo.
          </div>
        ) : (
          sessions.map((s) => {
            const active = s.sessionId === selectedId;
            return (
              <button
                key={s.sessionId}
                type="button"
                onClick={() => setSelectedId(s.sessionId)}
                className={`w-full text-left rounded-xl border p-3.5 transition-colors cursor-pointer ${
                  active
                    ? 'bg-cyan-500/10 border-cyan-500/35'
                    : 'bg-[#0c1018] border-slate-800/90 hover:border-slate-700'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="font-mono text-xs text-cyan-300 truncate">
                    {s.sessionId}
                  </div>
                  <span className="text-[11px] text-slate-500">
                    {formatRelativeTime(s.lastActivityAt)}
                  </span>
                </div>
                <div className="text-xs text-slate-200 font-medium mt-1">
                  {s.agentNames.join(', ')}
                </div>
                <div className="flex items-center flex-wrap gap-1.5 mt-2">
                  {s.providers.map((p) => (
                    <ProviderBadge key={p} provider={p} />
                  ))}
                  {s.warningCount > 0 && (
                    <span className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300 border border-amber-500/30">
                      <AlertTriangle className="w-2.5 h-2.5" />
                      {s.warningCount}
                    </span>
                  )}
                  {s.errorCount > 0 && (
                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-rose-500/15 text-rose-300 border border-rose-500/30">
                      {s.errorCount} err
                    </span>
                  )}
                </div>
                <div className="grid grid-cols-3 gap-2 mt-3 pt-2.5 border-t border-slate-800/70 text-[11px] font-mono">
                  <div>
                    <span className="text-slate-500">Spans:</span>{' '}
                    <span className="text-slate-200">{s.traceCount}</span>
                  </div>
                  <div>
                    <span className="text-slate-500">Tokens:</span>{' '}
                    <span className="text-slate-200">{formatTokens(s.totalTokens)}</span>
                  </div>
                  <div className="text-right text-emerald-300">
                    {formatUsd(s.totalCostUsd)}
                  </div>
                </div>
              </button>
            );
          })
        )}
      </div>

      {/* Right Waterfall / Execution Graph Detail */}
      <div className="lg:col-span-8 space-y-4">
        {loadError ? (
          <div className="rounded-xl border border-rose-500/35 bg-rose-950/15 p-8 text-center space-y-2">
            <div className="text-sm font-medium text-rose-200">
              Failed to load session waterfall
            </div>
            <div className="text-xs font-mono text-rose-300/80">{loadError}</div>
          </div>
        ) : loading || !waterfall ? (
          <div className="rounded-xl border border-slate-800 bg-[#0c1018] p-12 text-center text-sm text-slate-400">
            {loading ? 'Loading session waterfall...' : 'Select a session to inspect spans'}
          </div>
        ) : (
          <>
            {/* Session Overview Header */}
            <div className="rounded-xl border border-slate-800 bg-[#0c1018] p-4 flex flex-wrap items-center justify-between gap-4">
              <div>
                <div className="flex items-center gap-2">
                  <GitBranch className="w-4 h-4 text-cyan-400" />
                  <span className="font-mono text-sm font-semibold text-white">
                    {waterfall.session.sessionId}
                  </span>
                </div>
                <div className="text-xs text-slate-400 mt-1">
                  Agents: {waterfall.session.agentNames.join(', ')} &middot; Models:{' '}
                  <span className="font-mono text-slate-300">
                    {waterfall.session.models.join(', ')}
                  </span>
                </div>
              </div>
              <div className="flex items-center gap-5 text-xs font-mono">
                <div>
                  <div className="text-slate-500">Total Cost</div>
                  <div className="text-emerald-300 font-semibold text-sm">
                    {formatUsd(waterfall.session.totalCostUsd)}
                  </div>
                </div>
                <div>
                  <div className="text-slate-500">Total Duration</div>
                  <div className="text-slate-200 font-semibold text-sm">
                    {formatDuration(waterfall.session.totalDurationMs)}
                  </div>
                </div>
                <div>
                  <div className="text-slate-500">Peak Context</div>
                  <div className="text-cyan-300 font-semibold text-sm">
                    {waterfall.session.peakContextPct}%
                  </div>
                </div>
              </div>
            </div>

            {/* Prompt Cache-Busting Health Alert */}
            {waterfall.cacheHealth && waterfall.cacheHealth.brokenCount > 0 && (
              <div className="rounded-xl border border-amber-500/35 bg-amber-950/20 p-3.5 space-y-2 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="font-semibold text-amber-200 flex items-center gap-1.5">
                    <Flame className="w-4 h-4 text-amber-400" />
                    Prompt Cache-Busting Detected ({waterfall.cacheHealth.brokenCount} turn
                    {waterfall.cacheHealth.brokenCount > 1 ? 's' : ''} invalidated)
                  </div>
                  <span className="font-mono text-amber-300">
                    ~{waterfall.cacheHealth.totalWastedTokens.toLocaleString()} uncached tok ·{' '}
                    {formatUsd(waterfall.cacheHealth.totalWastedUsd)} wasted
                  </span>
                </div>
                <div className="space-y-1.5">
                  {waterfall.cacheHealth.breaks.slice(0, 3).map((b) => (
                    <div
                      key={b.traceId}
                      className="text-[11px] font-mono text-amber-100/90 bg-black/35 border border-amber-500/20 rounded-lg px-2.5 py-2 space-y-1"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span>
                          <button
                            type="button"
                            onClick={() => setInspectTraceId(b.traceId)}
                            className="text-cyan-300 hover:underline cursor-pointer"
                          >
                            {b.traceId}
                          </button>{' '}
                          · {b.analysis.reason}
                        </span>
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300 border border-amber-500/25">
                          {b.analysis.suspectedPattern} · line {b.analysis.divergeLine}
                        </span>
                      </div>
                      {b.analysis.prevSnippet && b.analysis.currSnippet && (
                        <div className="grid grid-cols-1 gap-0.5 pt-1 text-[10px] border-t border-slate-800/70">
                          <div className="text-rose-300/90 truncate">
                            - {b.analysis.prevSnippet.replace(/\n/g, ' ↵ ')}
                          </div>
                          <div className="text-emerald-300/90 truncate">
                            + {b.analysis.currSnippet.replace(/\n/g, ' ↵ ')}
                          </div>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* View Mode Toggle: Waterfall vs Interactive Execution Graph DAG */}
            <div className="rounded-xl border border-slate-800 bg-[#0c1018] p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1 bg-slate-950 border border-slate-800 rounded-lg p-0.5">
                  <button
                    type="button"
                    onClick={() => setViewMode('waterfall')}
                    className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-md text-xs font-medium cursor-pointer ${
                      viewMode === 'waterfall'
                        ? 'bg-cyan-500/20 text-cyan-200'
                        : 'text-slate-400 hover:text-white'
                    }`}
                  >
                    <Clock className="w-3.5 h-3.5" />
                    Gantt Waterfall
                  </button>
                  <button
                    type="button"
                    onClick={() => setViewMode('dag')}
                    className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-md text-xs font-medium cursor-pointer ${
                      viewMode === 'dag'
                        ? 'bg-cyan-500/20 text-cyan-200'
                        : 'text-slate-400 hover:text-white'
                    }`}
                  >
                    <Network className="w-3.5 h-3.5" />
                    Execution Graph (DAG)
                  </button>
                </div>

                <span className="text-[11px] font-mono text-slate-500">
                  Timeline span: {formatDuration(totalWindowMs)}
                </span>
              </div>

              {viewMode === 'dag' && dag ? (
                <div className="space-y-3">
                  <div className="overflow-x-auto rounded-xl border border-slate-800/90 bg-[#06090f] p-2">
                    <svg
                      width={dag.width}
                      height={dag.height}
                      className="block min-w-full"
                    >
                      <defs>
                        <marker
                          id="gb-arrow"
                          markerWidth="8"
                          markerHeight="8"
                          refX="7"
                          refY="4"
                          orient="auto"
                        >
                          <path d="M0,1 L7,4 L0,7 Z" fill="#22d3ee" fillOpacity="0.6" />
                        </marker>
                      </defs>

                      {/* Edges */}
                      {dag.nodes.map((node) => {
                        if (node.parentIndex === null) return null;
                        const parent = dag.nodes.find((n) => n.index === node.parentIndex);
                        if (!parent) return null;
                        const x1 = parent.x + 196;
                        const y1 = parent.y + 38;
                        const x2 = node.x;
                        const y2 = node.y + 38;
                        const midX = (x1 + x2) / 2;
                        return (
                          <path
                            key={`edge_${parent.index}_${node.index}`}
                            d={`M ${x1} ${y1} C ${midX} ${y1}, ${midX} ${y2}, ${x2} ${y2}`}
                            fill="none"
                            stroke="#22d3ee"
                            strokeOpacity="0.45"
                            strokeWidth="2"
                            markerEnd="url(#gb-arrow)"
                          />
                        );
                      })}

                      {/* Nodes */}
                      {dag.nodes.map((node) => {
                        const s = node.span;
                        const isSelected = s.traceId === selectedDagSpan?.traceId;
                        const isErr = s.status === 'error' || s.status === 'chaos_injected';
                        const strokeColor = isSelected
                          ? '#22d3ee'
                          : isErr
                            ? '#f43f5e'
                            : s.warnings.length > 0
                              ? '#f59e0b'
                              : '#334155';
                        const displayModel =
                          s.model.length > 22 ? `${s.model.slice(0, 21)}…` : s.model;
                        return (
                          <g
                            key={s.traceId}
                            role="button"
                            tabIndex={0}
                            aria-label={`Span ${node.index + 1}: ${s.model} (${s.traceId})`}
                            transform={`translate(${node.x}, ${node.y})`}
                            onClick={() => setSelectedNodeId(s.traceId)}
                            onDoubleClick={() => setInspectTraceId(s.traceId)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault();
                                setSelectedNodeId(s.traceId);
                              }
                            }}
                            className="cursor-pointer focus:outline-none"
                          >
                            <title>{`${s.model} · ${s.traceId} · ${formatDuration(s.durationMs)} · ${formatUsd(s.costUsd)}`}</title>
                            <rect
                              width={196}
                              height={76}
                              rx={10}
                              fill={isSelected ? '#0e1b2a' : '#0b1019'}
                              stroke={strokeColor}
                              strokeWidth={isSelected ? 2 : 1.2}
                            />
                            <text
                              x={12}
                              y={20}
                              fill="#94a3b8"
                              fontSize="10"
                              fontFamily="monospace"
                            >
                              #{node.index + 1} · {s.provider.toUpperCase()}
                            </text>
                            <text
                              x={184}
                              y={20}
                              textAnchor="end"
                              fill="#6ee7b7"
                              fontSize="10"
                              fontFamily="monospace"
                            >
                              {formatUsd(s.costUsd)}
                            </text>
                            <text
                              x={12}
                              y={40}
                              fill="#f8fafc"
                              fontSize="11.5"
                              fontWeight="600"
                              fontFamily="monospace"
                            >
                              {displayModel}
                            </text>
                            <text
                              x={12}
                              y={60}
                              fill="#64748b"
                              fontSize="10"
                              fontFamily="monospace"
                            >
                              {formatDuration(s.durationMs)} · {formatTokens(s.inputTokens)} in
                              {s.toolCallCount > 0 ? ` · ${s.toolCallCount} tool` : ''}
                            </text>
                          </g>
                        );
                      })}
                    </svg>
                  </div>

                  {/* Selected Node Inspector Bar */}
                  {selectedDagSpan && (
                    <div className="rounded-lg border border-cyan-500/30 bg-slate-950/75 p-3 space-y-2 text-xs">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-cyan-300 font-semibold">
                            {selectedDagSpan.traceId}
                          </span>
                          <span className="font-mono text-slate-200">{selectedDagSpan.model}</span>
                          <StatusBadge
                            status={selectedDagSpan.status}
                            httpStatus={selectedDagSpan.httpStatus}
                          />
                        </div>
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => setInspectTraceId(selectedDagSpan.traceId)}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-100 border border-slate-700 cursor-pointer"
                          >
                            <Eye className="w-3 h-3 text-cyan-400" />
                            Inspect Trace
                          </button>
                          <button
                            type="button"
                            onClick={() => onOpenReplay(selectedDagSpan.traceId)}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-cyan-500/15 hover:bg-cyan-500/25 text-cyan-200 border border-cyan-500/30 cursor-pointer"
                          >
                            <History className="w-3 h-3" />
                            Replay Turn
                          </button>
                        </div>
                      </div>
                      <div className="text-[11px] text-slate-300">
                        <strong className="text-slate-500">Input:</strong>{' '}
                        {selectedDagSpan.previewInput}
                      </div>
                      <div className="text-[11px] text-slate-400">
                        <strong className="text-slate-500">Output:</strong>{' '}
                        {selectedDagSpan.previewOutput || '—'}
                      </div>
                    </div>
                  )}
                </div>
              ) : (
                <div className="space-y-2.5">
                  {waterfall.spans.map((span, idx) => {
                    const leftPct = Math.min(92, (span.offsetMs / totalWindowMs) * 100);
                    const widthPct = Math.max(
                      3,
                      Math.min(100 - leftPct, (span.durationMs / totalWindowMs) * 100),
                    );
                    const barColor =
                      span.status === 'error' || span.status === 'chaos_injected'
                        ? 'bg-rose-500/80'
                        : span.status === 'cached'
                          ? 'bg-cyan-400/80'
                          : 'bg-emerald-500/80';

                    return (
                      <div
                        key={span.traceId}
                        className="rounded-lg border border-slate-800/80 bg-slate-950/60 p-3 space-y-2"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                          <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
                            <span className="w-5 h-5 shrink-0 rounded-full bg-slate-800 text-slate-300 flex items-center justify-center font-mono text-[10px]">
                              {idx + 1}
                            </span>
                            <button
                              type="button"
                              onClick={() => setInspectTraceId(span.traceId)}
                              className="font-mono text-cyan-300 hover:underline shrink-0 cursor-pointer"
                            >
                              {span.traceId}
                            </button>
                            <span className="font-mono text-slate-300 truncate max-w-[165px]">
                              {span.model}
                            </span>
                            <StatusBadge status={span.status} httpStatus={span.httpStatus} />
                            {span.toolCallCount > 0 && (
                              <span className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300 shrink-0">
                                <Wrench className="w-2.5 h-2.5" />
                                {span.toolCallCount} tool
                              </span>
                            )}
                          </div>
                          <div className="flex items-center gap-2 font-mono text-[11px] shrink-0 whitespace-nowrap">
                            <span className="text-slate-400">
                              {formatTokens(span.inputTokens)}/{formatTokens(span.outputTokens)}
                            </span>
                            <span className="text-emerald-300">{formatUsd(span.costUsd)}</span>
                            <span className="text-slate-500 hidden xl:inline">
                              cum {formatUsd(span.cumulativeCostUsd)}
                            </span>
                            <button
                              type="button"
                              onClick={() => setInspectTraceId(span.traceId)}
                              className="flex items-center gap-1 px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer"
                            >
                              <Eye className="w-3 h-3 text-cyan-400" />
                              Inspect
                            </button>
                            <button
                              type="button"
                              onClick={() => onOpenReplay(span.traceId)}
                              className="flex items-center gap-1 px-2 py-0.5 rounded bg-slate-800 hover:bg-cyan-500/20 text-cyan-300 cursor-pointer"
                            >
                              <History className="w-3 h-3" />
                              Replay
                            </button>
                          </div>
                        </div>

                        <div className="h-3 rounded bg-slate-900 border border-slate-800 relative overflow-hidden">
                          <div
                            style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                            className={`absolute top-0 bottom-0 rounded ${barColor}`}
                            title={`Offset +${span.offsetMs}ms · Duration ${span.durationMs}ms`}
                          />
                        </div>

                        <div className="flex items-center justify-between text-[11px] text-slate-400 gap-4">
                          <span className="truncate">
                            <strong className="text-slate-500">In:</strong> {span.previewInput}
                          </span>
                          <span className="shrink-0 font-mono text-slate-300">
                            {formatDuration(span.durationMs)}
                          </span>
                        </div>

                        {span.warnings.length > 0 && (
                          <div className="flex flex-wrap gap-1.5 pt-0.5">
                            {span.warnings.map((w, wi) => (
                              <span
                                key={wi}
                                className="text-[10px] font-mono px-2 py-0.5 rounded bg-amber-500/10 border border-amber-500/30 text-amber-300"
                              >
                                {w.code}: {w.title}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Context Token Growth Across Turns */}
            <div className="rounded-xl border border-slate-800 bg-[#0c1018] p-4 space-y-3">
              <div className="text-xs font-semibold text-slate-200 flex items-center gap-1.5">
                <Layers className="w-3.5 h-3.5 text-purple-400" />
                Context Window Growth Across Turns
              </div>
              <div className="overflow-x-auto">
                <div
                  className="flex items-end gap-2 h-28 pt-2"
                  style={{ minWidth: waterfall.spans.length > 12 ? `${waterfall.spans.length * 42}px` : undefined }}
                >
                  {(() => {
                    const maxTok = Math.max(
                      1,
                      ...waterfall.spans.map((s) => s.inputTokens),
                    );
                    return waterfall.spans.map((s, idx) => {
                      const hPct = Math.max(8, (s.inputTokens / maxTok) * 100);
                      return (
                        <button
                          key={s.traceId}
                          type="button"
                          onClick={() => setInspectTraceId(s.traceId)}
                          title={`Turn ${idx + 1}: ${s.inputTokens.toLocaleString()} input tokens (${s.traceId})`}
                          className="flex-1 min-w-[32px] flex flex-col items-center gap-1 h-full justify-end cursor-pointer group"
                        >
                          <div className="text-[10px] font-mono text-slate-400 group-hover:text-white">
                            {formatTokens(s.inputTokens)}
                          </div>
                          <div
                            style={{ height: `${hPct}%` }}
                            className={`w-full max-w-[44px] rounded-t transition-opacity group-hover:opacity-100 ${
                              s.warnings.length > 0 ? 'bg-amber-500/75' : 'bg-cyan-500/70'
                            }`}
                          />
                          <div className="text-[10px] font-mono text-slate-500">
                            T{idx + 1}
                          </div>
                        </button>
                      );
                    });
                  })()}
                </div>
              </div>
            </div>
          </>
        )}
      </div>

      {/* In-Context Trace Inspector Drawer */}
      <TraceInspectorDrawer
        trace={inspectDetail}
        loading={inspectLoading}
        onClose={() => setInspectTraceId(null)}
        onUpdated={(updated) => {
          setInspectDetail(updated);
          onDataChanged?.();
        }}
        onDeleted={() => {
          setInspectTraceId(null);
          onDataChanged?.();
        }}
        onOpenReplay={onOpenReplay}
        onOpenSession={(sid) => setSelectedId(sid)}
        onNotify={(tone, title, detail) => onNotify?.(tone, title, detail)}
      />
    </div>
  );
}
