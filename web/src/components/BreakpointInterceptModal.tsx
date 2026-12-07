import React, { useEffect, useState } from 'react';
import { Ban, Bug, Clock, ExternalLink, Play } from 'lucide-react';
import { api } from '../lib/api';
import type { PendingBreakpoint } from '../lib/types';
import { BreakpointPhaseBadge } from './Badges';

interface BreakpointInterceptModalProps {
  pending: PendingBreakpoint[];
  onOpenBreakpointsTab: () => void;
  onResolved: () => void;
  onNotify?: (tone: 'info' | 'success' | 'warn' | 'error', title: string, detail?: string) => void;
}

export function BreakpointInterceptModal({
  pending,
  onOpenBreakpointsTab,
  onResolved,
  onNotify,
}: BreakpointInterceptModalProps) {
  const [resolving, setResolving] = useState(false);
  const [nowMs, setNowMs] = useState(Date.now());

  const first = pending[0];

  useEffect(() => {
    if (!first) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [first?.id]);

  const remainSec = first
    ? Math.max(0, Math.ceil((new Date(first.expiresAt).getTime() - nowMs) / 1000))
    : 0;

  useEffect(() => {
    if (first && remainSec === 0) {
      onResolved();
    }
  }, [first?.id, remainSec, onResolved]);

  if (!first) return null;

  const isResponse = first.phase === 'response';

  const quickResume = async () => {
    setResolving(true);
    try {
      await api.resolveBreakpoint(first.id, { action: 'resume' });
      onResolved();
    } catch (err) {
      onNotify?.('error', 'Failed to resume breakpoint', (err as Error).message);
      onResolved();
    } finally {
      setResolving(false);
    }
  };

  const quickAbort = async () => {
    setResolving(true);
    try {
      await api.resolveBreakpoint(first.id, {
        action: 'abort',
        abortStatusCode: 499,
        abortMessage: 'Quick-aborted from Breakpoint Banner',
      });
      onResolved();
    } catch (err) {
      onNotify?.('error', 'Failed to abort breakpoint', (err as Error).message);
      onResolved();
    } finally {
      setResolving(false);
    }
  };

  return (
    <div
      role="status"
      aria-live="assertive"
      className="fixed bottom-4 left-4 right-4 md:left-64 md:right-6 z-50 max-w-2xl mx-auto"
    >
      <div
        className={`rounded-2xl border backdrop-blur px-4 py-3 flex flex-wrap items-center justify-between gap-3 ${
          isResponse
            ? 'border-violet-500/45 bg-[#100a18]/95 shadow-[0_0_32px_rgba(139,92,246,0.22)]'
            : 'border-rose-500/45 bg-[#120911]/95 shadow-[0_0_32px_rgba(244,63,94,0.22)]'
        }`}
      >
        <div className="flex items-center gap-3 min-w-0">
          <div
            className={`w-8 h-8 rounded-lg border flex items-center justify-center shrink-0 ${
              isResponse
                ? 'bg-violet-500/20 border-violet-500/40'
                : 'bg-rose-500/20 border-rose-500/40'
            }`}
          >
            <Bug
              className={`w-4 h-4 animate-pulse ${
                isResponse ? 'text-violet-300' : 'text-rose-300'
              }`}
            />
          </div>
          <div className="min-w-0">
            <div className="text-xs font-semibold text-white flex flex-wrap items-center gap-2">
              <span>Breakpoint Hit ({pending.length} paused)</span>
              <BreakpointPhaseBadge phase={first.phase ?? 'request'} />
              {isResponse && (
                <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-cyan-500/15 border border-cyan-500/35 text-cyan-200">
                  HTTP {first.responseStatusCode ?? 200}
                </span>
              )}
              <span
                className={`font-mono text-[11px] ${
                  isResponse ? 'text-violet-300' : 'text-rose-300'
                }`}
              >
                {first.model}
              </span>
              <span
                className={`inline-flex items-center gap-1 font-mono text-[10px] px-1.5 py-0.5 rounded border ${
                  remainSec <= 15
                    ? 'bg-rose-500/25 border-rose-500/45 text-rose-200 font-bold'
                    : 'bg-slate-900/90 border-slate-700 text-slate-300'
                }`}
              >
                <Clock className="w-2.5 h-2.5" />
                {remainSec}s
              </span>
            </div>
            <div className="text-[11px] text-slate-300 truncate">
              Rule "{first.ruleName}" paused {isResponse ? 'inbound response for' : 'request from'}{' '}
              {first.agentName} ({first.endpoint})
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            disabled={resolving}
            onClick={quickAbort}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium bg-rose-500/20 hover:bg-rose-500/30 text-rose-200 border border-rose-500/35 disabled:opacity-50 cursor-pointer"
          >
            <Ban className="w-3 h-3" />
            Abort
          </button>
          <button
            type="button"
            disabled={resolving}
            onClick={quickResume}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-200 border border-emerald-500/35 disabled:opacity-50 cursor-pointer"
          >
            <Play className="w-3 h-3 fill-current" />
            {isResponse ? 'Deliver' : 'Resume'}
          </button>
          <button
            type="button"
            onClick={onOpenBreakpointsTab}
            className={`inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-semibold text-slate-950 cursor-pointer ${
              isResponse
                ? 'bg-violet-400 hover:bg-violet-300'
                : 'bg-rose-500 hover:bg-rose-400'
            }`}
          >
            <ExternalLink className="w-3 h-3" />
            Inspect & Edit
          </button>
        </div>
      </div>
    </div>
  );
}
