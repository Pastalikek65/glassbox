import React, { useEffect, useState } from 'react';
import {
  ArrowRight,
  GitCompare,
  Play,
  RotateCcw,
  SlidersHorizontal,
} from 'lucide-react';
import { api, formatDuration, formatUsd } from '../lib/api';
import type {
  NormalizedMessage,
  ReplayDiffResult,
  TraceRecord,
  TraceSummary,
} from '../lib/types';

interface ReplayViewProps {
  traces: TraceSummary[];
  initialTraceId: string | null;
  onReplaySaved: () => void;
}

const POPULAR_MODELS = [
  'gpt-5',
  'gpt-5-mini',
  'gpt-4.1',
  'gpt-4.1-mini',
  'gpt-4o',
  'claude-sonnet-4-5',
  'claude-opus-4-5',
  'claude-haiku-4-5',
  'gemini-2.5-pro',
  'gemini-2.5-flash',
  'qwen2.5-coder:32b',
];

export function ReplayView({
  traces,
  initialTraceId,
  onReplaySaved,
}: ReplayViewProps) {
  const defaultTrace = traces.find((t) => t.provider !== 'mcp') ?? traces[0];
  const [selectedId, setSelectedId] = useState<string>(
    initialTraceId ?? defaultTrace?.id ?? '',
  );
  const [baseTrace, setBaseTrace] = useState<TraceRecord | null>(null);
  const [model, setModel] = useState('');
  const [temperature, setTemperature] = useState<number>(0.2);
  const [systemPrompt, setSystemPrompt] = useState('');
  const [userPrompt, setUserPrompt] = useState('');
  const [simulate, setSimulate] = useState(true);
  const [running, setRunning] = useState(false);
  const [diffResult, setDiffResult] = useState<ReplayDiffResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (initialTraceId) setSelectedId(initialTraceId);
  }, [initialTraceId]);

  useEffect(() => {
    if (!selectedId && traces.length > 0) {
      const preferred = traces.find((t) => t.provider !== 'mcp') ?? traces[0]!;
      setSelectedId(preferred.id);
    }
  }, [traces, selectedId]);

  useEffect(() => {
    if (!selectedId) {
      setBaseTrace(null);
      return;
    }
    let cancelled = false;
    api
      .getTrace(selectedId)
      .then((t) => {
        if (cancelled) return;
        setBaseTrace(t);
        setModel(t.model);
        setTemperature(t.temperature ?? 0.2);
        setSystemPrompt(t.systemPrompt);
        const lastUser = [...t.messages].reverse().find((m) => m.role === 'user');
        setUserPrompt(lastUser?.content ?? '');
        setDiffResult(null);
        setError(null);
      })
      .catch((err) => {
        if (cancelled) return;
        setBaseTrace(null);
        setError((err as Error).message || 'Failed to load source trace');
      });
    return () => {
      cancelled = true;
    };
  }, [selectedId]);

  const handleRunReplay = async () => {
    if (!baseTrace) return;
    setRunning(true);
    setError(null);
    try {
      const updatedMessages: NormalizedMessage[] = baseTrace.messages.map((m, idx) => {
        const lastUserIdx = baseTrace.messages.findLastIndex((x) => x.role === 'user');
        if (idx === lastUserIdx) {
          return { ...m, content: userPrompt };
        }
        return m;
      });
      if (updatedMessages.length === 0 && userPrompt) {
        updatedMessages.push({ role: 'user', content: userPrompt });
      }

      const res = await api.replayTrace({
        sourceTraceId: baseTrace.id,
        model,
        temperature,
        systemPrompt,
        messages: updatedMessages,
        simulate,
      });
      setDiffResult(res);
      onReplaySaved();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setRunning(false);
    }
  };

  return (
    <div className="space-y-5">
      {/* Header / Trace Picker */}
      <div className="rounded-xl border border-slate-800 bg-[#0c1018] p-4 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3 flex-1 min-w-[260px]">
          <GitCompare className="w-5 h-5 text-cyan-400 shrink-0" />
          <div className="flex-1 max-w-lg">
            <label className="block text-[11px] uppercase tracking-wider text-slate-400 mb-1">
              Source Trace for Time-Travel
            </label>
            <select
              value={selectedId}
              onChange={(e) => setSelectedId(e.target.value)}
              className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs font-mono text-slate-200 focus:outline-none focus:border-cyan-500/50"
            >
              {traces.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.id} — {t.model} ({t.agentName}) — {t.previewInput.slice(0, 48)}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="flex items-center gap-3">
          <label className="flex items-center gap-2 text-xs text-slate-300 bg-slate-950 border border-slate-800 px-3 py-1.5 rounded-lg cursor-pointer">
            <input
              type="checkbox"
              checked={simulate}
              onChange={(e) => setSimulate(e.target.checked)}
              className="accent-cyan-400"
            />
            Local Sandbox Mode (Zero API Key)
          </label>
          <button
            onClick={handleRunReplay}
            disabled={!baseTrace || running}
            className="flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-semibold bg-cyan-500 hover:bg-cyan-400 text-slate-950 transition-colors disabled:opacity-50 cursor-pointer"
          >
            <Play className="w-3.5 h-3.5 fill-current" />
            {running ? 'Replaying...' : 'Run Replay & Diff'}
          </button>
        </div>
      </div>

      {error && (
        <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 p-3 text-xs text-rose-200">
          {error}
        </div>
      )}

      {/* Empty State or Editor + Controls */}
      {!baseTrace && traces.length === 0 ? (
        <div className="rounded-xl border border-slate-800 bg-[#0c1018] p-12 text-center text-xs text-slate-400">
          No captured traces available yet. Send a request through Glassbox or click <strong>Seed Demo</strong> to start time-travel debugging.
        </div>
      ) : null}

      {baseTrace && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          <div className="lg:col-span-5 rounded-xl border border-slate-800 bg-[#0c1018] p-4 space-y-4">
            <div className="flex items-center justify-between">
              <div className="text-xs font-semibold text-slate-200 flex items-center gap-1.5">
                <SlidersHorizontal className="w-3.5 h-3.5 text-cyan-400" />
                Fork Parameters
              </div>
              <button
                onClick={() => {
                  setModel(baseTrace.model);
                  setTemperature(baseTrace.temperature ?? 0.2);
                  setSystemPrompt(baseTrace.systemPrompt);
                  const lastUser = [...baseTrace.messages].reverse().find((m) => m.role === 'user');
                  setUserPrompt(lastUser?.content ?? '');
                }}
                className="flex items-center gap-1 text-[11px] text-slate-400 hover:text-slate-200 cursor-pointer"
              >
                <RotateCcw className="w-3 h-3" />
                Reset
              </button>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">Target Model</label>
                <input
                  list="glassbox-models"
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                  className="w-full px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs font-mono text-slate-200 focus:outline-none focus:border-cyan-500/50"
                />
                <datalist id="glassbox-models">
                  {POPULAR_MODELS.map((m) => (
                    <option key={m} value={m} />
                  ))}
                </datalist>
              </div>

              <div>
                <label className="block text-[11px] text-slate-400 mb-1">
                  Temperature: <span className="font-mono text-cyan-300">{temperature}</span>
                </label>
                <input
                  type="range"
                  min={0}
                  max={1.5}
                  step={0.1}
                  value={temperature}
                  onChange={(e) => setTemperature(Number(e.target.value))}
                  className="w-full accent-cyan-400 mt-2"
                />
              </div>
            </div>

            <div>
              <label className="block text-[11px] text-slate-400 mb-1">System Prompt</label>
              <textarea
                rows={4}
                value={systemPrompt}
                onChange={(e) => setSystemPrompt(e.target.value)}
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs font-mono text-slate-200 focus:outline-none focus:border-cyan-500/50"
              />
            </div>

            <div>
              <label className="block text-[11px] text-slate-400 mb-1">Latest User Prompt</label>
              <textarea
                rows={5}
                value={userPrompt}
                onChange={(e) => setUserPrompt(e.target.value)}
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs font-mono text-slate-200 focus:outline-none focus:border-cyan-500/50"
              />
            </div>
          </div>

          {/* Right: Output Diff & Delta Metrics */}
          <div className="lg:col-span-7 rounded-xl border border-slate-800 bg-[#0c1018] p-4 flex flex-col space-y-4">
            {!diffResult ? (
              <div className="flex-1 flex flex-col items-center justify-center text-center py-12 space-y-3">
                <div className="text-xs font-medium text-slate-300">
                  Original Response ({baseTrace.model})
                </div>
                <pre className="w-full text-left rounded-lg bg-slate-950 border border-slate-800 p-3 text-xs text-slate-300 whitespace-pre-wrap max-h-72 overflow-y-auto">
                  {baseTrace.outputText || baseTrace.errorMessage || '(Tool call only)'}
                </pre>
                <p className="text-xs text-slate-500">
                  Tweak model, temperature, or prompt on the left and click{' '}
                  <strong className="text-cyan-300">Run Replay & Diff</strong>.
                </p>
              </div>
            ) : (
              <>
                {/* Delta KPI Bar */}
                <div className="grid grid-cols-4 gap-2.5 text-xs">
                  <div className="rounded-lg bg-slate-950 border border-slate-800 p-2.5">
                    <div className="text-slate-500">Model</div>
                    <div className="font-mono text-slate-200 mt-0.5 flex items-center gap-1 truncate">
                      <span>{diffResult.baseTrace.model}</span>
                      <ArrowRight className="w-3 h-3 text-cyan-400 shrink-0" />
                      <span className="text-cyan-300">{diffResult.replayedTrace.model}</span>
                    </div>
                  </div>
                  <div className="rounded-lg bg-slate-950 border border-slate-800 p-2.5">
                    <div className="text-slate-500">Cost Delta</div>
                    <div
                      className={`font-mono mt-0.5 ${
                        diffResult.stats.costDeltaUsd <= 0
                          ? 'text-emerald-300'
                          : 'text-amber-300'
                      }`}
                    >
                      {diffResult.stats.costDeltaUsd > 0 ? '+' : ''}
                      {formatUsd(diffResult.stats.costDeltaUsd)}
                    </div>
                  </div>
                  <div className="rounded-lg bg-slate-950 border border-slate-800 p-2.5">
                    <div className="text-slate-500">Latency Delta</div>
                    <div
                      className={`font-mono mt-0.5 ${
                        diffResult.stats.latencyDeltaMs <= 0
                          ? 'text-emerald-300'
                          : 'text-amber-300'
                      }`}
                    >
                      {diffResult.stats.latencyDeltaMs > 0 ? '+' : ''}
                      {formatDuration(diffResult.stats.latencyDeltaMs)}
                    </div>
                  </div>
                  <div className="rounded-lg bg-slate-950 border border-slate-800 p-2.5">
                    <div className="text-slate-500">Line Similarity</div>
                    <div className="font-mono text-cyan-300 mt-0.5">
                      {diffResult.stats.similarityPct}% (+{diffResult.stats.addedLines} / -
                      {diffResult.stats.removedLines})
                    </div>
                  </div>
                </div>

                {/* Unified Line Diff */}
                <div className="rounded-lg border border-slate-800 bg-slate-950 overflow-hidden">
                  <div className="px-3 py-2 border-b border-slate-800 bg-slate-900/60 flex items-center justify-between text-[11px] font-mono text-slate-400">
                    <span>
                      Diff: {diffResult.baseTrace.id} vs {diffResult.replayedTrace.id}
                    </span>
                    <span>
                      Tokens: {diffResult.baseTrace.totalTokens} &rarr;{' '}
                      {diffResult.replayedTrace.totalTokens}
                    </span>
                  </div>
                  <div className="max-h-96 overflow-y-auto font-mono text-xs divide-y divide-slate-900/60">
                    {diffResult.lines.map((line, i) => (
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
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
