import React from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  DatabaseZap,
  Flame,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import type {
  BreakpointPhase,
  DiagnosticSeverity,
  Provider,
  TraceStatus,
} from '../lib/types';

export function ProviderBadge({ provider }: { provider: Provider }) {
  const styles: Record<Provider, string> = {
    openai: 'bg-emerald-500/10 text-emerald-300 border-emerald-500/25',
    anthropic: 'bg-amber-500/10 text-amber-300 border-amber-500/25',
    gemini: 'bg-sky-500/10 text-sky-300 border-sky-500/25',
    ollama: 'bg-violet-500/10 text-violet-300 border-violet-500/25',
    mcp: 'bg-fuchsia-500/10 text-fuchsia-300 border-fuchsia-500/25',
    azure: 'bg-blue-500/15 text-blue-300 border-blue-500/35',
    bedrock: 'bg-orange-500/15 text-orange-300 border-orange-500/35',
    custom: 'bg-slate-500/10 text-slate-300 border-slate-500/25',
  };

  const labels: Record<Provider, string> = {
    openai: 'OpenAI',
    anthropic: 'Anthropic',
    gemini: 'Gemini',
    ollama: 'Ollama',
    mcp: 'MCP',
    azure: 'Azure',
    bedrock: 'Bedrock',
    custom: 'Custom',
  };

  return (
    <span
      className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium border ${styles[provider] ?? styles.custom}`}
    >
      {labels[provider] ?? provider}
    </span>
  );
}

export function BreakpointPhaseBadge({
  phase = 'request',
  compact = false,
}: {
  phase?: BreakpointPhase;
  compact?: boolean;
}) {
  const styles: Record<BreakpointPhase, string> = {
    request: 'bg-rose-500/15 text-rose-200 border-rose-500/35',
    response: 'bg-violet-500/15 text-violet-200 border-violet-500/35',
    both: 'bg-cyan-500/15 text-cyan-200 border-cyan-500/35',
  };

  const labels: Record<BreakpointPhase, string> = compact
    ? { request: 'REQ', response: 'RES', both: 'REQ+RES' }
    : { request: 'REQUEST', response: 'RESPONSE', both: 'REQ + RES' };

  return (
    <span
      className={`inline-flex items-center px-1.5 py-0.5 rounded font-mono text-[10px] font-semibold tracking-wide border ${styles[phase] ?? styles.request}`}
    >
      {labels[phase] ?? labels.request}
    </span>
  );
}

export function StatusBadge({
  status,
  httpStatus,
}: {
  status: TraceStatus;
  httpStatus?: number;
}) {
  if (status === 'cached') {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium bg-cyan-500/10 text-cyan-300 border border-cyan-500/25">
        <DatabaseZap className="w-3 h-3" />
        Cache Hit
      </span>
    );
  }
  if (status === 'chaos_injected') {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium bg-orange-500/10 text-orange-300 border border-orange-500/30">
        <Flame className="w-3 h-3" />
        Chaos {httpStatus ?? 500}
      </span>
    );
  }
  if (status === 'error') {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium bg-rose-500/10 text-rose-300 border border-rose-500/30">
        <XCircle className="w-3 h-3" />
        Error {httpStatus ?? ''}
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium bg-emerald-500/10 text-emerald-300 border border-emerald-500/25">
      <CheckCircle2 className="w-3 h-3" />
      {httpStatus ?? 200} OK
    </span>
  );
}

export function SeverityBadge({
  severity,
  count,
}: {
  severity: DiagnosticSeverity | null;
  count: number;
}) {
  if (!severity || count === 0) return null;
  const cls =
    severity === 'critical'
      ? 'bg-rose-500/15 text-rose-300 border-rose-500/30'
      : severity === 'warn'
        ? 'bg-amber-500/15 text-amber-300 border-amber-500/30'
        : 'bg-sky-500/15 text-sky-300 border-sky-500/30';

  const Icon = severity === 'info' ? ShieldCheck : AlertTriangle;

  return (
    <span
      className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] font-medium border ${cls}`}
    >
      <Icon className="w-3 h-3" />
      {count}
    </span>
  );
}
