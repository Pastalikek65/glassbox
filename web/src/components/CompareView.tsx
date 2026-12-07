import React, { useEffect, useState } from 'react';
import {
  ArrowLeftRight,
  Columns2,
  Cpu,
  List,
} from 'lucide-react';
import { api, formatDuration, formatTokens, formatUsd } from '../lib/api';
import type { ReplayDiffResult, TraceRecord, TraceSummary } from '../lib/types';
import { ProviderBadge, StatusBadge } from './Badges';

interface CompareViewProps {
  traces: TraceSummary[];
  initialLeftId: string | null;
  initialRightId: string | null;
}

export function CompareView({
  traces,
  initialLeftId,
  initialRightId,
}: CompareViewProps) {
  const llmTraces = traces.filter((t) => t.provider !== 'mcp');
  const defaultLeft = initialLeftId ?? llmTraces[0]?.id ?? traces[0]?.id ?? '';
  const defaultRight =
    initialRightId ?? llmTraces[1]?.id ?? traces[1]?.id ?? defaultLeft;
  const [leftId, setLeftId] = useState(defaultLeft);
  const [rightId, setRightId] = useState(defaultRight);
  const [diff, setDiff] = useState<ReplayDiffResult | null>(null);
  const [viewMode, setViewMode] = useState<'split' | 'unified'>('split');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (initialLeftId) setLeftId(initialLeftId);
    if (initialRightId) setRightId(initialRightId);
  }, [initialLeftId, initialRightId]);

  useEffect(() => {
    const preferred = traces.filter((t) => t.provider !== 'mcp');
    const pool = preferred.length >= 2 ? preferred : traces;
    if (!leftId && pool[0]) setLeftId(pool[0].id);
    if (!rightId && (pool[1] || pool[0])) setRightId((pool[1] ?? pool[0])!.id);
  }, [traces, leftId, rightId]);

  useEffect(() => {
    if (!leftId || !rightId) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    api
      .compareTraces(leftId, rightId)
      .then((res) => {
        if (!cancelled) setDiff(res);
      })
      .catch((err) => {
        if (!cancelled) {
          setDiff(null);
          setError((err as Error).message || 'Failed to compute trace diff');
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [leftId, rightId]);

  return (
    <div className="space-y-5">
      {/* Selector Bar */}
      <div className="rounded-xl border border-slate-800 bg-[#0c1018] p-4 flex flex-wrap items-end justify-between gap-4">
        <div className="grid grid-cols-1 md:grid-cols-11 gap-3 flex-1 min-w-[300px] items-end">
          <div className="md:col-span-5">
            <label className="block text-[11px] uppercase tracking-wider text-slate-400 mb-1">
              Baseline Trace (A)
            </label>
            <select
              value={leftId}
              onChange={(e) => setLeftId(e.target.value)}
              className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs font-mono text-slate-200"
            >
              {traces.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.id} — {t.model} ({formatUsd(t.costUsd)})
                </option>
              ))}
            </select>
          </div>

          <div className="md:col-span-1 flex justify-center pb-1">
            <button
              onClick={() => {
                setLeftId(rightId);
                setRightId(leftId);
              }}
              title="Swap A and B"
              className="p-2 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-800 text-cyan-300 cursor-pointer"
            >
              <ArrowLeftRight className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="md:col-span-5">
            <label className="block text-[11px] uppercase tracking-wider text-slate-400 mb-1">
              Comparison Trace (B)
            </label>
            <select
              value={rightId}
              onChange={(e) => setRightId(e.target.value)}
              className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs font-mono text-slate-200"
            >
              {traces.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.id} — {t.model} ({formatUsd(t.costUsd)})
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="flex items-center bg-slate-950 border border-slate-800 rounded-lg p-0.5 text-xs">
          <button
            onClick={() => setViewMode('split')}
            className={`flex items-center gap-1.5 px-2.5 py-1 rounded-md cursor-pointer ${
              viewMode === 'split' ? 'bg-slate-800 text-cyan-300' : 'text-slate-400'
            }`}
          >
            <Columns2 className="w-3.5 h-3.5" />
            Split
          </button>
          <button
            onClick={() => setViewMode('unified')}
            className={`flex items-center gap-1.5 px-2.5 py-1 rounded-md cursor-pointer ${
              viewMode === 'unified' ? 'bg-slate-800 text-cyan-300' : 'text-slate-400'
            }`}
          >
            <List className="w-3.5 h-3.5" />
            Unified Diff
          </button>
        </div>
      </div>

      {error ? (
        <div className="rounded-xl border border-rose-500/35 bg-rose-950/20 p-8 text-center text-xs text-rose-200 font-mono">
          {error}
        </div>
      ) : loading || !diff ? (
        <div className="rounded-xl border border-slate-800 bg-[#0c1018] p-12 text-center text-sm text-slate-400">
          {traces.length === 0
            ? 'No traces available to compare.'
            : loading
              ? 'Computing trace comparison...'
              : 'Select two traces above to compare.'}
        </div>
      ) : (
        <>
          {/* Delta KPI Cards */}
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-xs">
            <DeltaCard
              label="Cost Delta (B - A)"
              value={`${diff.stats.costDeltaUsd > 0 ? '+' : ''}${formatUsd(diff.stats.costDeltaUsd)}`}
              sub={`${formatUsd(diff.baseTrace.costUsd)} vs ${formatUsd(diff.replayedTrace.costUsd)}`}
              favorable={diff.stats.costDeltaUsd <= 0}
            />
            <DeltaCard
              label="Latency Delta"
              value={`${diff.stats.latencyDeltaMs > 0 ? '+' : ''}${formatDuration(diff.stats.latencyDeltaMs)}`}
              sub={`${formatDuration(diff.baseTrace.durationMs)} vs ${formatDuration(diff.replayedTrace.durationMs)}`}
              favorable={diff.stats.latencyDeltaMs <= 0}
            />
            <DeltaCard
              label="Token Delta"
              value={`${diff.stats.tokenDelta > 0 ? '+' : ''}${formatTokens(diff.stats.tokenDelta)}`}
              sub={`${formatTokens(diff.baseTrace.totalTokens)} vs ${formatTokens(diff.replayedTrace.totalTokens)}`}
              favorable={diff.stats.tokenDelta <= 0}
            />
            <DeltaCard
              label="Output Similarity"
              value={`${diff.stats.similarityPct}%`}
              sub={`+${diff.stats.addedLines} added / -${diff.stats.removedLines} removed`}
              favorable={diff.stats.similarityPct >= 70}
            />
          </div>

          {/* Side-by-Side Context X-Ray */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <TraceMiniCard title="Trace A (Baseline)" trace={diff.baseTrace} />
            <TraceMiniCard title="Trace B (Comparison)" trace={diff.replayedTrace} />
          </div>

          {/* Output Diff Viewer */}
          {viewMode === 'split' ? (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="rounded-xl border border-slate-800 bg-[#0c1018] overflow-hidden">
                <div className="px-4 py-2.5 border-b border-slate-800 bg-slate-900/50 text-xs font-mono text-slate-300 flex items-center justify-between">
                  <span>Trace A Output ({diff.baseTrace.model})</span>
                  <span className="text-slate-500">{diff.baseTrace.outputTokens} tok</span>
                </div>
                <pre className="p-4 text-xs text-slate-200 whitespace-pre-wrap break-words font-mono max-h-[420px] overflow-y-auto leading-relaxed">
                  {diff.baseTrace.outputText ||
                    (diff.baseTrace.outputToolCalls.length > 0
                      ? JSON.stringify(diff.baseTrace.outputToolCalls, null, 2)
                      : null) ||
                    diff.baseTrace.errorMessage ||
                    '(No text output)'}
                </pre>
              </div>

              <div className="rounded-xl border border-slate-800 bg-[#0c1018] overflow-hidden">
                <div className="px-4 py-2.5 border-b border-slate-800 bg-slate-900/50 text-xs font-mono text-cyan-300 flex items-center justify-between">
                  <span>Trace B Output ({diff.replayedTrace.model})</span>
                  <span className="text-slate-500">{diff.replayedTrace.outputTokens} tok</span>
                </div>
                <pre className="p-4 text-xs text-slate-200 whitespace-pre-wrap break-words font-mono max-h-[420px] overflow-y-auto leading-relaxed">
                  {diff.replayedTrace.outputText ||
                    (diff.replayedTrace.outputToolCalls.length > 0
                      ? JSON.stringify(diff.replayedTrace.outputToolCalls, null, 2)
                      : null) ||
                    diff.replayedTrace.errorMessage ||
                    '(No text output)'}
                </pre>
              </div>
            </div>
          ) : (
            <div className="rounded-xl border border-slate-800 bg-slate-950 overflow-hidden">
              <div className="px-4 py-2.5 border-b border-slate-800 bg-slate-900/60 text-xs font-mono text-slate-400">
                Unified Line Diff ({diff.baseTrace.id} &rarr; {diff.replayedTrace.id})
              </div>
              <div className="max-h-[460px] overflow-y-auto font-mono text-xs divide-y divide-slate-900/60">
                {diff.lines.map((line, i) => (
                  <div
                    key={i}
                    className={`flex px-3 py-1 whitespace-pre-wrap break-words ${
                      line.type === 'added'
                        ? 'bg-emerald-500/12 text-emerald-200'
                        : line.type === 'removed'
                          ? 'bg-rose-500/12 text-rose-200'
                          : 'text-slate-400'
                    }`}
                  >
                    <span className="w-8 shrink-0 text-slate-600 select-none">
                      {line.leftLine ?? ''}
                    </span>
                    <span className="w-8 shrink-0 text-slate-600 select-none">
                      {line.rightLine ?? ''}
                    </span>
                    <span className="w-5 shrink-0 select-none font-bold">
                      {line.type === 'added' ? '+' : line.type === 'removed' ? '-' : ' '}
                    </span>
                    <span className="flex-1">{line.text || ' '}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function DeltaCard({
  label,
  value,
  sub,
  favorable,
}: {
  label: string;
  value: string;
  sub: string;
  favorable: boolean;
}) {
  return (
    <div className="rounded-xl border border-slate-800 bg-[#0c1018] p-3.5">
      <div className="text-slate-400">{label}</div>
      <div
        className={`text-lg font-bold font-mono mt-1 ${
          favorable ? 'text-emerald-300' : 'text-amber-300'
        }`}
      >
        {value}
      </div>
      <div className="text-[11px] text-slate-500 font-mono mt-0.5 truncate">{sub}</div>
    </div>
  );
}

function TraceMiniCard({ title, trace }: { title: string; trace: TraceRecord }) {
  const b = trace.contextBreakdown;
  const total = Math.max(1, b.totalInputTokens);
  const segs = [
    { name: 'Sys', val: b.systemTokens, cls: 'bg-cyan-500' },
    { name: 'Tools', val: b.toolSchemaTokens, cls: 'bg-amber-500' },
    { name: 'Hist', val: b.historyTokens, cls: 'bg-indigo-500' },
    { name: 'ToolOut', val: b.toolOutputTokens, cls: 'bg-purple-500' },
    { name: 'User', val: b.currentUserTokens, cls: 'bg-emerald-500' },
  ];

  return (
    <div className="rounded-xl border border-slate-800 bg-[#0c1018] p-4 space-y-2.5">
      <div className="flex items-center justify-between text-xs">
        <span className="font-semibold text-slate-200 flex items-center gap-1.5">
          <Cpu className="w-3.5 h-3.5 text-cyan-400" />
          {title}
        </span>
        <div className="flex items-center gap-1.5">
          <ProviderBadge provider={trace.provider} />
          <StatusBadge status={trace.status} httpStatus={trace.httpStatus} />
        </div>
      </div>
      <div className="text-xs font-mono text-slate-400">
        {trace.model} &middot; {b.totalInputTokens.toLocaleString()} in /{' '}
        {trace.outputTokens.toLocaleString()} out ({b.utilizationPct}% ctx)
      </div>
      <div className="h-3 w-full rounded-full bg-slate-950 overflow-hidden flex border border-slate-800">
        {segs.map((s) => {
          const pct = (s.val / total) * 100;
          if (pct <= 0) return null;
          return (
            <div
              key={s.name}
              style={{ width: `${pct}%` }}
              title={`${s.name}: ${s.val} tok`}
              className={s.cls}
            />
          );
        })}
      </div>
    </div>
  );
}
